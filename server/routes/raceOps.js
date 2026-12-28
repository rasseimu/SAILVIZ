// server/routes/raceOps.js
// レース運営(020)の API の中身。routes/races.js が、読めるレースかと権限を確かめてから呼ぶ。
//   GET    /api/races/:id/ops                 { now, version, state }(無ければ version 0・state null。運営でない人には記録と記号を出さない)
//   PUT    /api/races/:id/ops                 { baseVersion, state } → 同じ形。版が違えば 409 conflict(今の状態つき)、終わったレースは 409 race_ended
//   GET    /api/races/:id/committee           { members: [{ publicId, name, relation, role? }], hasTeam, teamAll }(作った人だけ)
//   POST   /api/races/:id/committee/search    { q } → { candidates: [同じ形の 1 人] }。名前の部分一致は同じ組織の部員だけ、公開 ID・メールの全部一致は誰でも。
//                                             検索の言葉(名前・メール)は、配信基盤のログに残らないように、URL でなく本文で受ける
//   POST   /api/races/:id/committee           { publicId } → 201(もう入っていれば 200)
//   DELETE /api/races/:id/committee/:publicId
//   PUT    /api/races/:id/committee/team      { on } 組織の部員の全員を足す・「全員」で足した分を外す
//   POST   /api/races/:id/rounds/lines        { rounds } → { lines: [{ windDeg, startLine, finishLine }] }(区切りの下書き。保存しない)
// 人の情報は公開 ID・名前・同じチームかどうかだけ。メールと内部の userId は、応答にもログにも出さない。
import { send } from './http.js';
import { err } from './jsonApi.js';
import { raceStatus } from '../domain/race.js';
import { validateOpsState, publicOpsState } from '../domain/raceOps.js';
import { validateLineRounds } from '../domain/raceScoring.js';
import { createRateLimiter } from '../domain/rateLimit.js';
import { displayNameFor } from '../domain/displayName.js';

const PER_MINUTE = 30; // 検索・追加は、1 人 1 分にこの回数まで
const CANDIDATES_MAX = 20;
const Q_MAX = 200;
const PUBLIC_ID_RE = /^[1-9]\d{7}$/;

// 検索の言葉と名前の比べ方: 全角・半角をそろえ、空白を除き、小文字にする。
const normalizeQuery = (s) => String(s ?? '').normalize('NFKC').replace(/\s/g, '').toLowerCase();

export function createRaceOpsHandlers({ races, accounts, blocks = null, results = null, now = () => Date.now() }) {
  const searchLimit = createRateLimiter({ max: PER_MINUTE, windowMs: 60_000 });
  const addLimit = createRateLimiter({ max: PER_MINUTE, windowMs: 60_000 });
  const limited = (res, limiter, key) => {
    const r = limiter.check(key, now());
    if (r.limited) {
      send(res, 429, { error: { code: 'rate_limited', message: '回数が多すぎます。少し待ってからやり直してください' } },
        { 'retry-after': String(Math.max(1, Math.ceil(r.retryAfterMs / 1000))) });
      return true;
    }
    limiter.record(key, now());
    return false;
  };

  const isCreator = (me, race) => race.createdByUserId != null && race.createdByUserId === me.userId;
  const canOperate = (me, race) => isCreator(me, race) || races.isCommittee(race.id, me.userId);

  // 詳細に足す ops({ version, state } か null)。
  const opsOf = (race, operator) => {
    const cur = races.getOps(race.id);
    if (!cur) return null;
    const state = JSON.parse(cur.state);
    return { version: cur.version, state: operator ? state : publicOpsState(state) };
  };
  const opsBody = (race, operator) => ({ now: now(), ...(opsOf(race, operator) ?? { version: 0, state: null }) });

  // ---- 運営の登録 ----
  const teamOf = (race) => new Set(race.orgId == null ? [] : accounts.listMembers(race.orgId).map((m) => m.user_id));
  // 運営に足せる人か: 退会していない・作った人でない・ブロックした人でもされた人でもない。
  const eligibility = (race, me, blocked) => {
    const blockers = blocks?.blockersOf(me.userId) ?? new Set();
    return (u) => !!u && u.deleted_at == null && u.id !== race.createdByUserId && !blocked.has(u.id) && !blockers.has(u.id);
  };
  const personJson = (u, team) => {
    const mate = team.has(u.id);
    return {
      publicId: accounts.ensurePublicId(u.id), name: displayNameFor(u), relation: mate ? 'team' : 'other',
      ...(mate ? { role: u.account_kind ?? null } : {}),
    };
  };
  const committeeBody = (race, me, blocked) => {
    const team = teamOf(race);
    const rows = races.committeeOf(race.id);
    const inIds = new Set(rows.map((r) => r.userId));
    const eligible = eligibility(race, me, blocked);
    const mates = [...team].map((id) => accounts.getUser(id)).filter(eligible);
    return {
      members: rows.map((r) => accounts.getUser(r.userId)).filter((u) => u && u.deleted_at == null && u.id !== race.createdByUserId).map((u) => personJson(u, team)),
      hasTeam: race.orgId != null,
      teamAll: mates.length > 0 && mates.every((u) => inIds.has(u.id)),
    };
  };

  const handlers = {
    getOps({ res, me, race }) { return send(res, 200, opsBody(race, canOperate(me, race))); },

    putOps({ res, race, body }) {
      if (!Number.isSafeInteger(body?.baseVersion) || body.baseVersion < 0) return err(res, 422, 'invalid_input', 'baseVersion は 0 以上の整数にしてください');
      const v = validateOpsState(body.state, new Set(races.entriesOf(race.id).map((e) => e.id)));
      if (!v.ok) return err(res, v.tooLarge ? 413 : 422, v.tooLarge ? 'too_large' : 'invalid_input', v.message);
      const text = JSON.stringify(v.value);
      const cur = races.getOps(race.id);
      const version = cur?.version ?? 0;
      // 応答が届かなかった再送(版が 1 つ前で、中身が保存済みと同じ)は、何もせず今の版を返す。
      if (cur && body.baseVersion === version - 1 && cur.state === text) return send(res, 200, opsBody(race, true));
      if (raceStatus(race, now()) === 'ended') return err(res, 409, 'race_ended', '終わったレースは進められません');
      if (body.baseVersion !== version) {
        return send(res, 409, { error: { code: 'conflict', message: 'ほかの運営が更新しました' }, ...opsBody(race, true) });
      }
      const t = now();
      races.saveOps(race.id, { version: version + 1, state: text }, t);
      // 秒読み・レースが始まったのに予定の開始がまだ先なら、今に早める(選手の位置を受け取り、区切りを保存できるように)。
      if (v.value.phase === 'running' && t < race.startsAt) {
        races.update(race.id, { startsAt: t }, t);
        results?.recomputeRace(race.id);
      }
      return send(res, 200, { now: t, version: version + 1, state: v.value });
    },

    committee({ res, me, race, blocked }) { return send(res, 200, committeeBody(race, me, blocked)); },

    committeeSearch({ res, me, race, body, blocked }) {
      if (typeof body?.q !== 'string') return err(res, 422, 'invalid_input', 'q は文字列にしてください');
      const q = normalizeQuery(body.q.slice(0, Q_MAX));
      if (!q) return send(res, 200, { candidates: [] });
      if (limited(res, searchLimit, me.userId)) return undefined;
      const eligible = eligibility(race, me, blocked);
      const inIds = new Set(races.committeeOf(race.id).map((r) => r.userId));
      const team = teamOf(race);
      const found = new Map();
      const consider = (u) => { if (eligible(u) && !inIds.has(u.id)) found.set(u.id, u); };
      if (PUBLIC_ID_RE.test(q)) consider(accounts.getUserByPublicId(q));
      if (q.includes('@')) {
        // 確認の済んだアドレスだけ(他人のアドレスで登録しただけの人が、候補に出ないように)。
        const u = accounts.getUserByEmail(q);
        if (u?.email_verified_at != null) consider(u);
      }
      for (const id of team) {
        const u = accounts.getUser(id);
        if (u && normalizeQuery(displayNameFor(u)).includes(q)) consider(u);
      }
      return send(res, 200, { candidates: [...found.values()].slice(0, CANDIDATES_MAX).map((u) => personJson(u, team)) });
    },

    committeeAdd({ res, me, race, body, blocked }) {
      if (typeof body?.publicId !== 'string') return err(res, 422, 'invalid_input', 'publicId は文字列にしてください');
      if (limited(res, addLimit, me.userId)) return undefined;
      const u = PUBLIC_ID_RE.test(body.publicId) ? accounts.getUserByPublicId(body.publicId) : null;
      if (!eligibility(race, me, blocked)(u)) return err(res, 404, 'not_found', '利用者が見つかりません');
      const added = races.addCommittee(race.id, u.id, 'manual', now());
      return send(res, added ? 201 : 200, committeeBody(race, me, blocked));
    },

    committeeRemove({ res, me, race, m, blocked }) {
      const u = PUBLIC_ID_RE.test(m[1]) ? accounts.getUserByPublicId(m[1]) : null;
      if (u) races.removeCommittee(race.id, u.id);
      return send(res, 200, committeeBody(race, me, blocked));
    },

    committeeTeam({ res, me, race, body, blocked }) {
      if (typeof body?.on !== 'boolean') return err(res, 422, 'invalid_input', 'on は true か false にしてください');
      if (body.on) {
        const eligible = eligibility(race, me, blocked);
        for (const id of teamOf(race)) if (eligible(accounts.getUser(id))) races.addCommittee(race.id, id, 'team', now());
      } else {
        races.removeTeamCommittee(race.id);
      }
      return send(res, 200, committeeBody(race, me, blocked));
    },

    roundLines({ res, race, body }) {
      const v = validateLineRounds(body, race);
      if (!v.ok) return err(res, 422, 'invalid_input', v.message);
      const lines = results ? results.linesOf(race.id, v.value) : v.value.map(() => ({ windDeg: null, startLine: null, finishLine: null }));
      return send(res, 200, { lines });
    },
  };

  return { handlers, isCreator, canOperate, opsOf };
}

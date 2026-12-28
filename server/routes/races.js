// server/routes/races.js
// アプリ向け API のうちレース(016。races・race_entries・race_live_points・race_penalties・race_videos)。
//   GET    /api/races?q=&status=all|live|upcoming|ended|joined   { races: [一覧の 1 件] }(live → upcoming → ended の順。live・upcoming は今に近い順、ended は新しい順)
//   POST   /api/races        { name, startsAt, venue?, venueLat?, venueLon?, className?, visibility: org|public, finishLine? } → 201 で詳細
//   GET    /api/races/:id    詳細
//   PATCH  /api/races/:id    送ったキーだけ(name・startsAt・venue・venueLat+venueLon・className・finishLine)→ 詳細。visibility は作成後に変えられない
//   POST   /api/races/:id/end        終了にする(live のときだけ。もう終わっていれば何もせず 200)→ 詳細
//   DELETE /api/races/:id    → 204
//   POST   /api/races/:id/entries          { boatNo, displayName? } → 201 で自分の参加(再送は更新)
//   PATCH  /api/races/:id/entries/me       { boatNo?, displayName?, sessionId? } → 自分の参加。sessionId は本人の記録だけ(null で外す)
//   DELETE /api/races/:id/entries/me       → 204
//   POST   /api/races/:id/live             { points: [{ t, lat, lon, speed }] }(参加者だけ・live のときだけ・200 点まで)→ 204
//   GET    /api/races/:id/tracks?since=ms&from=ms&to=ms  { now, tracks: [{ entryId, points: [[t, lat, lon, speed]] }] }(from・to で、1 レースなど一部の時間だけを細かく取る)
//   GET    /api/races/:id/results          { results: [...], penalties: [...] }
//   GET    /api/races/:id/rounds           1 日のレースの区切り・着順・総合(019)。形は roundsJson
//   PUT    /api/races/:id/rounds           { rounds: [{ id?, startsAt, goalAt, startLine?, finishLine }] } 区切りを丸ごと入れ替えて集計する → GET rounds と同じ形
//   PUT    /api/races/:id/discards         { discards: 0 | 1 }(カットレースの数)→ 同じ形
//   PUT    /api/races/:id/rounds/:roundId/results/:entryId   { code: DNF|DNS|OCS|DSQ|null } か { finishedMs } → 同じ形
//   PUT    /api/races/:id/entries/:entryId/finish   { finishedMs | null } → 結果(GET results と同じ形)
//   POST   /api/races/:id/penalties        { entryId, kind, t? } → 201 でペナルティ 1 件
//   DELETE /api/races/:id/penalties/:pid   → 204(取り消し)
//   GET|POST /api/races/:id/videos         共有した動画の一覧・共有({ videoId })
//   DELETE /api/races/:id/videos/:videoId  → 204(共有をやめる)
//   GET    /api/races/:id/videos/:videoId/stream | /media   再生(練習動画と同じ処理 createVideoStreamer)
//   GET|PUT /api/races/:id/ops、…/committee(POST search・team・:publicId)、POST …/rounds/lines   レース運営(020。routes/raceOps.js)
// 読めるのは domain/race.js の canReadRace(全体公開はログインした全員、組織限定はその組織の部員とレースの運営。読めないレースは無いレースと同じ 404)。
// 権限(ほかの人は 403):
//   作成者か主催組織の管理者: 編集・削除・結果(フィニッシュ)の手入力・ペナルティの追加と取り消し
//   作成者・運営・主催組織の管理者: 終了・レースの区切りと下書き・カットレース・レースごとの記号
//   作成者・運営: 運営の状態の書き込み。作成者だけ: 運営の登録
// ブロック(017)した人が作ったレースは、一覧から外し、詳細と配下の API(参加・結果・航跡・動画など全部)を 404 にする(ctx.getBlocked)。
// 共有した動画は、アップロードした人か共有した人がブロックした人なら、一覧・再生から外す。他人のレースの参加者の艇・結果は隠さない。
// 応答に出す人の情報は、艇番・表示名・自分かどうか(isMe)だけ。乗員(crew)・ほかの人の userId・メールは出さない。
// 記録の公開範囲(rec_sessions.visibility)はレースに参加しても変えない。航跡は、参加に付けた記録のうち、レースの時間の中だけを返す。
// 未ログイン・共有ログインは 401、本文を待つ間に退会していたら 401。エラーは { error: { code, message } }。
import { send } from './http.js';
import { err, readJson } from './jsonApi.js';
import { blockedOf } from '../blocking.js';
import {
  raceStatus, raceWindow, canReadRace, canManageRace, entryName, rankResults, thinPoints,
  validateRaceCreate, validateRacePatch, validateEntryCreate, validateEntryPatch, validateLivePoints,
  validateFinish, validatePenalty, validateVideoShare, LIVE_POINTS_PER_ENTRY_MAX,
} from '../domain/race.js';
import { validateRounds, validateDiscards, validateRoundResult, scoreRound, standings, SINGLE_ROUND_ID } from '../domain/raceScoring.js';
import { createRaceReadable } from '../raceAccess.js';
import { createRaceOpsHandlers } from './raceOps.js';

const dec = (s) => { try { return decodeURIComponent(s); } catch { return null; } };
const STATUSES = ['all', 'live', 'upcoming', 'ended', 'joined'];
const PLAYABLE = ['ready', 'archiving', 'archived'];
const Q_MAX = 100;
const OPS_BODY_MAX = 96 * 1024; // state(64KB まで)と baseVersion が入る大きさ

const ROUTES = [
  ['GET', /^\/api\/races$/, 'list'],
  ['POST', /^\/api\/races$/, 'create'],
  ['GET', /^\/api\/races\/([^/]+)$/, 'detail'],
  ['PATCH', /^\/api\/races\/([^/]+)$/, 'patch'],
  ['DELETE', /^\/api\/races\/([^/]+)$/, 'remove'],
  ['POST', /^\/api\/races\/([^/]+)\/end$/, 'end'],
  ['POST', /^\/api\/races\/([^/]+)\/entries$/, 'join'],
  ['PATCH', /^\/api\/races\/([^/]+)\/entries\/me$/, 'patchEntry'],
  ['DELETE', /^\/api\/races\/([^/]+)\/entries\/me$/, 'leave'],
  ['PUT', /^\/api\/races\/([^/]+)\/entries\/([^/]+)\/finish$/, 'finish'],
  ['POST', /^\/api\/races\/([^/]+)\/live$/, 'live'],
  ['GET', /^\/api\/races\/([^/]+)\/tracks$/, 'tracks'],
  ['GET', /^\/api\/races\/([^/]+)\/results$/, 'results'],
  ['GET', /^\/api\/races\/([^/]+)\/rounds$/, 'rounds'],
  ['PUT', /^\/api\/races\/([^/]+)\/rounds$/, 'putRounds'],
  ['PUT', /^\/api\/races\/([^/]+)\/discards$/, 'discards'],
  ['PUT', /^\/api\/races\/([^/]+)\/rounds\/([^/]+)\/results\/([^/]+)$/, 'roundResult'],
  ['POST', /^\/api\/races\/([^/]+)\/rounds\/lines$/, 'roundLines'],
  ['GET', /^\/api\/races\/([^/]+)\/ops$/, 'getOps'],
  ['PUT', /^\/api\/races\/([^/]+)\/ops$/, 'putOps'],
  ['GET', /^\/api\/races\/([^/]+)\/committee$/, 'committee'],
  ['POST', /^\/api\/races\/([^/]+)\/committee\/search$/, 'committeeSearch'],
  ['POST', /^\/api\/races\/([^/]+)\/committee$/, 'committeeAdd'],
  ['PUT', /^\/api\/races\/([^/]+)\/committee\/team$/, 'committeeTeam'],
  ['DELETE', /^\/api\/races\/([^/]+)\/committee\/([^/]+)$/, 'committeeRemove'],
  ['POST', /^\/api\/races\/([^/]+)\/penalties$/, 'addPenalty'],
  ['DELETE', /^\/api\/races\/([^/]+)\/penalties\/([^/]+)$/, 'cancelPenalty'],
  ['GET', /^\/api\/races\/([^/]+)\/videos$/, 'listVideos'],
  ['POST', /^\/api\/races\/([^/]+)\/videos$/, 'shareVideo'],
  ['DELETE', /^\/api\/races\/([^/]+)\/videos\/([^/]+)$/, 'unshareVideo'],
  ['GET', /^\/api\/races\/([^/]+)\/videos\/([^/]+)\/stream$/, 'streamVideo'],
  ['GET', /^\/api\/races\/([^/]+)\/videos\/([^/]+)\/media$/, 'mediaVideo'],
];
// 本文を読むルート(読んだあとに退会していないかも確かめる)。
const WITH_BODY = new Set(['create', 'patch', 'join', 'patchEntry', 'finish', 'live', 'addPenalty', 'shareVideo', 'putRounds', 'discards', 'roundResult',
  'putOps', 'committeeSearch', 'committeeAdd', 'committeeTeam', 'roundLines']);
// 作成者か主催組織の管理者だけのルート。
const MANAGE = new Set(['patch', 'remove', 'finish', 'addPenalty', 'cancelPenalty']);
// 作成者・レースの運営・主催組織の管理者のルート(レースを進めて、区切って、終える)。
const PROCEED = new Set(['end', 'putRounds', 'discards', 'roundResult', 'roundLines']);
const OPERATE = new Set(['putOps']); // 作成者かレースの運営
const CREATOR = new Set(['committee', 'committeeSearch', 'committeeAdd', 'committeeTeam', 'committeeRemove']); // 作成者だけ

export function createRacesRoute({ races, sessions = null, videos = null, accounts, results = null, streamer = null, blocks = null, now = () => Date.now() }) {
  const canRead = createRaceReadable(races);
  const ops = createRaceOpsHandlers({ races, accounts, blocks, results, now });
  // 本文(JSON)を読む。読めなければ応答を送って undefined。
  const readBody = async (req, res, limit) => {
    try { return await readJson(req, limit); } catch (e) {
      if (e.code === 'too_large') err(res, 413, 'too_large', '本文が大きすぎます');
      else err(res, 422, 'invalid_input', 'JSON を読めません');
      return undefined;
    }
  };

  const manageOf = (subject, race) => canManageRace(subject, race, {
    isOrgAdmin: race.orgId != null && !!accounts.isOrgAdmin(race.orgId, subject.userId),
  });

  // ---- 応答の形 ----
  const summaryJson = (race, { entryCount, joined }) => ({
    id: race.id, name: race.name, startsAt: race.startsAt, endedAt: race.endedAt, status: raceStatus(race, now()),
    venue: race.venue, venueLat: race.venueLat, venueLon: race.venueLon, className: race.className,
    visibility: race.visibility, entryCount, joined,
  });
  // 参加者の名前は、表示名(未設定ならアカウント名。'' なら出さない)だけ。userId・乗員は出さない。
  const entryJson = (e, subject) => ({
    id: e.id, boatNo: e.boatNo, name: entryName(e), hasTrack: e.hasTrack, isMe: e.userId === subject.userId,
  });
  const detailJson = (race, subject) => {
    const entries = races.entriesOf(race.id);
    const mine = entries.find((e) => e.userId === subject.userId) ?? null;
    return {
      ...summaryJson(race, { entryCount: entries.length, joined: !!mine }),
      course: race.course, finishLine: race.finishLine, canManage: manageOf(subject, race),
      isCreator: ops.isCreator(subject, race), canOperate: ops.canOperate(subject, race),
      ops: ops.opsOf(race, ops.canOperate(subject, race)), // レース運営の状態({ version, state } か null)
      myEntryId: mine?.id ?? null, entries: entries.map((e) => entryJson(e, subject)),
    };
  };
  const penaltyJson = (p) => ({ id: p.id, entryId: p.entryId, kind: p.kind, source: p.source, t: p.t, lat: p.lat, lon: p.lon });
  const resultsJson = (race) => {
    const entries = races.entriesOf(race.id);
    const pens = races.penaltiesOf(race.id);
    const counts = new Map();
    for (const p of pens) counts.set(p.entryId, (counts.get(p.entryId) ?? 0) + 1);
    const rows = rankResults(entries.map((e) => ({
      entryId: e.id, boatNo: e.boatNo, name: entryName(e), finishedMs: e.finishedMs, penaltyCount: counts.get(e.id) ?? 0, joinedAt: e.joinedAt,
    })), race.startsAt);
    return { results: rows, penalties: pens.map(penaltyJson) };
  };

  // 区切り。区切っていないレースは、フィニッシュした艇が 1 艇でもあれば、1 本だけのレースとして返す(区切る機能より前のレース。id は SINGLE_ROUND_ID)。
  const roundsWithResults = (race, entries) => {
    const rounds = races.roundsOf(race.id);
    if (rounds.length) {
      const by = new Map(races.roundResultsOf(race.id).map((r) => [`${r.roundId}|${r.entryId}`, r]));
      return rounds.map((round) => ({ round, resultOf: (entryId) => by.get(`${round.id}|${entryId}`) ?? null }));
    }
    const done = entries.filter((e) => e.finishedMs != null);
    if (!done.length) return [];
    const by = new Map(done.map((e) => [e.id, e]));
    return [{
      round: {
        id: SINGLE_ROUND_ID, startsAt: race.startsAt, goalAt: Math.max(race.startsAt + 1, ...done.map((e) => e.finishedMs)),
        firstFinishAt: null, startLine: null, finishLine: race.finishLine, windDeg: null,
      },
      resultOf: (entryId) => by.get(entryId) ?? null,
    }];
  };
  // { discards, rounds: [{ id, number, startsAt, goalAt, firstFinishAt(1 着ゴール), startLine, finishLine, windDeg(風向の推定), results: [着順] }], standings: [総合の順] }
  const roundsJson = (race) => {
    const entries = races.entriesOf(race.id);
    const list = entries.map((e) => ({ entryId: e.id, joinedAt: e.joinedAt }));
    const pens = races.penaltiesOf(race.id);
    const scored = roundsWithResults(race, entries).map(({ round, resultOf }) => ({ round, rows: scoreRound(round, list, resultOf) }));
    return {
      discards: race.discards,
      // 時刻の無いペナルティ(区切る機能より前の手入力)は、1 本目に数える。
      rounds: scored.map(({ round, rows }, i) => ({
        id: round.id, number: i + 1, startsAt: round.startsAt, goalAt: round.goalAt, firstFinishAt: round.firstFinishAt,
        startLine: round.startLine, finishLine: round.finishLine, windDeg: round.windDeg,
        results: rows.map((r) => ({
          ...r, penaltyCount: pens.filter((p) => p.entryId === r.entryId && (p.t == null ? i === 0 : p.t >= round.startsAt && p.t <= (r.finishedMs ?? round.goalAt))).length,
        })),
      })),
      standings: standings(scored.map((s) => s.rows), list, race.discards),
    };
  };

  // 共有した動画 s(アップロードした人 v.uploaderUserId・共有した人 s.sharedByUserId)が、ブロックした人のものか。
  const hiddenVideo = (blocked, v, s) => blocked.has(v.uploaderUserId) || blocked.has(s.sharedByUserId);
  // レースに共有した動画の行(ブロックした人のものは無いのと同じ)。
  const playableShared = (race, videoId, blocked) => {
    const s = races.getSharedVideo(race.id, videoId);
    const v = s ? videos.get(videoId) : null;
    return v && !hiddenVideo(blocked, v, s) ? v : null;
  };

  // 区切っていない 1 本だけのレースを、区切りとして保存する。無ければ null。
  const saveSingle = (race) => {
    const s = roundsWithResults(race, races.entriesOf(race.id))[0]?.round;
    return s?.id === SINGLE_ROUND_ID ? races.saveSingleRound(race.id, s, now()) : null;
  };

  // ---- 各ルート。ctx = { req, res, me(主体), race(読めたレース)、body, m(正規表現の一致)、blocked(ブロックした人の userId の Set) } ----
  const H = {
    ...ops.handlers, // レース運営(020)

    // 一覧
    list({ req, res, me, blocked }) {
      const sp = new URL(req.url, 'http://localhost').searchParams;
      const status = sp.get('status') ?? 'all';
      if (!STATUSES.includes(status)) return err(res, 422, 'invalid_input', `status は ${STATUSES.join('・')} のどれかにしてください`);
      const q = (sp.get('q') ?? '').slice(0, Q_MAX);
      const rows = races.list({ now: now(), status, q, orgIds: me.orgIds ?? [], userId: me.userId, excludeCreatorIds: [...blocked] }).filter((r) => canReadRace(me, r, { isCommittee: r.committee }));
      return send(res, 200, { races: rows.map((r) => summaryJson(r, r)) });
    },

    create({ res, me, body }) {
      const v = validateRaceCreate(body);
      if (!v.ok) return err(res, 422, 'invalid_input', v.message);
      // 組織限定は、いま表示中の組織(X-Sailviz-Org か所属の先頭)が要る。全体公開でも、あれば主催組織にする。
      const orgId = me.activeOrgId ?? null;
      if (v.value.visibility === 'org' && orgId == null) return err(res, 422, 'org_required', '組織に所属していないと、チーム内のレースは作れません');
      const race = races.insert({ ...v.value, orgId, createdByUserId: me.userId, now: now() });
      return send(res, 201, detailJson(race, me));
    },

    detail({ res, me, race }) { return send(res, 200, detailJson(race, me)); },

    patch({ res, me, race, body }) {
      const v = validateRacePatch(body);
      if (!v.ok) return err(res, 422, 'invalid_input', v.message);
      const patch = { ...v.value };
      if (patch.visibility !== undefined) {
        // 参加した人は、見える範囲を前提に参加している。作ったあとに広げたり狭めたりしない。
        if (patch.visibility !== race.visibility) return err(res, 422, 'invalid_input', 'visibility は作成後に変えられません');
        delete patch.visibility;
      }
      const startsAt = patch.startsAt;
      const lineChanged = patch.finishLine !== undefined;
      const updated = races.update(race.id, patch, now());
      if (!updated) return err(res, 404, 'not_found', 'レースが見つかりません');
      // 開始時刻・フィニッシュラインは結果の計算に使うので、記録のある参加を計算し直す。
      if ((startsAt !== undefined && startsAt !== race.startsAt) || lineChanged) results?.recomputeRace(race.id);
      return send(res, 200, detailJson(updated, me));
    },

    end({ res, me, race }) {
      const status = raceStatus(race, now());
      if (status === 'upcoming') return err(res, 409, 'race_not_started', 'まだ始まっていないレースは終了できません');
      const updated = status === 'live' ? races.end(race.id, now()) : race;
      return send(res, 200, detailJson(updated, me));
    },

    remove({ res, race }) {
      races.remove(race.id);
      return res.writeHead(204, { 'cache-control': 'no-store' }).end();
    },

    // ---- 参加 ----
    join({ res, me, race, body }) {
      const v = validateEntryCreate(body);
      if (!v.ok) return err(res, 422, 'invalid_input', v.message);
      const e = races.upsertEntry({ raceId: race.id, userId: me.userId, ...v.value, now: now() });
      return send(res, 201, entryJson(e, me));
    },

    patchEntry({ res, me, race, body }) {
      const cur = races.entryOf(race.id, me.userId);
      if (!cur) return err(res, 404, 'not_found', 'このレースに参加していません');
      const v = validateEntryPatch(body);
      if (!v.ok) return err(res, 422, 'invalid_input', v.message);
      const { sessionId, ...rest } = v.value;
      // 記録は本人のものだけ(他人の記録・無い記録は同じ 404)。
      if (typeof sessionId === 'string') {
        const s = sessions?.get(sessionId);
        if (!s || s.owner_user_id !== me.userId) return err(res, 404, 'not_found', '記録が見つかりません');
      }
      if (Object.keys(rest).length) races.updateEntry(cur.id, rest);
      // 同じ記録の再送では何もしない(確定した記録の点は変わらない。確定前に付けた記録は、確定のあとに計算する)。
      if (sessionId !== undefined && sessionId !== cur.sessionId) {
        races.setSession(cur.id, sessionId); // 別の記録に替える・外すときは、前の記録から出した結果(自動のフィニッシュ・ペナルティ)も消える
        if (sessionId !== null) {
          // 計算に失敗したら記録を外してから 500 にする(付いたままだと、再送が「同じ記録」になり計算されない)。
          try { results?.recomputeEntry(cur.id); } catch (e) { races.setSession(cur.id, cur.sessionId, { keepPast: false }); throw e; }
        }
      }
      return send(res, 200, entryJson(races.getEntry(cur.id), me));
    },

    leave({ res, me, race }) {
      const cur = races.entryOf(race.id, me.userId);
      if (!cur) return err(res, 404, 'not_found', 'このレースに参加していません');
      races.deleteEntry(cur.id);
      return res.writeHead(204, { 'cache-control': 'no-store' }).end();
    },

    // ---- レース中の位置 ----
    live({ res, me, race, body }) {
      const v = validateLivePoints(body);
      if (!v.ok) return err(res, 422, 'invalid_input', v.message);
      const cur = races.entryOf(race.id, me.userId);
      if (!cur) return err(res, 403, 'not_entered', 'このレースに参加していません');
      if (raceStatus(race, now()) !== 'live') return err(res, 409, 'race_not_live', 'レースは進行中ではありません');
      // 確定した記録が付いていれば、航跡はそちらを使うので位置の点は溜めない。レースの時間の外の点も捨てる。
      const rec = cur.sessionId ? sessions?.get(cur.sessionId) : null;
      if (!(rec && rec.status === 'finalized')) {
        const w = raceWindow(race);
        const room = Math.max(0, LIVE_POINTS_PER_ENTRY_MAX - races.countLive(cur.id));
        const pts = v.value.filter((p) => p.t >= w.from && p.t <= w.to).slice(0, room);
        if (pts.length) races.insertLive(cur.id, pts);
      }
      return res.writeHead(204, { 'cache-control': 'no-store' }).end();
    },

    // 艇ごとの航跡。確定した記録の点(録り直していれば全部)と、記録の無い時間の位置の点(どちらもレースの時間の中だけ)。since より後だけ。1 艇 1500 点まで間引く。
    tracks({ req, res, race }) {
      const raw = new URL(req.url, 'http://localhost').searchParams.get('since');
      if (raw !== null && !/^\d{1,16}$/.test(raw)) return err(res, 422, 'invalid_input', 'since は ms の整数にしてください');
      const since = raw === null ? null : Number(raw);
      const w = raceWindow(race);
      // from・to は、レースの時間の中で絞り込む。
      const range = {};
      for (const k of ['from', 'to']) {
        const v = new URL(req.url, 'http://localhost').searchParams.get(k);
        if (v !== null && !/^\d{1,16}$/.test(v)) return err(res, 422, 'invalid_input', `${k} は ms の整数にしてください`);
        range[k] = v === null ? w[k] : Number(v);
      }
      const from = Math.max(w.from, range.from);
      const to = Math.min(w.to, range.to);
      const tracks = [];
      for (const e of races.entriesOf(race.id)) {
        const src = results ? results.entryPoints(e.id, { from, to, since }) : races.livePoints(e.id, { from, to, since });
        const pts = src.map((p) => [p.t, p.lat, p.lon, p.speed ?? null]);
        if (pts.length) tracks.push({ entryId: e.id, points: thinPoints(pts) });
      }
      return send(res, 200, { now: now(), tracks });
    },

    // ---- 結果 ----
    results({ res, race }) { return send(res, 200, resultsJson(race)); },

    finish({ res, race, body, m }) {
      const entry = races.getEntry(m[1]);
      if (!entry || entry.raceId !== race.id) return err(res, 404, 'not_found', '参加が見つかりません');
      const v = validateFinish(body, race);
      if (!v.ok) return err(res, 422, 'invalid_input', v.message);
      races.setManualFinish(entry.id, v.value.finishedMs);
      return send(res, 200, resultsJson(race));
    },

    // ---- 1 日の中のレースの区切り(019) ----
    rounds({ res, race }) { return send(res, 200, roundsJson(race)); },

    putRounds({ res, race, body }) {
      const v = validateRounds(body, race);
      if (!v.ok) return err(res, 422, 'invalid_input', v.message);
      // codes はこのレースの参加の分だけ残す(ほかのレースの ID や知らない ID を保存しない)。
      const mine = new Set(races.entriesOf(race.id).map((e) => e.id));
      let list = v.value.map((r) => (r.codes ? { ...r, codes: Object.fromEntries(Object.entries(r.codes).filter(([id]) => mine.has(id))) } : r));
      if (list.some((r) => r.id === SINGLE_ROUND_ID)) {
        const saved = saveSingle(race);
        list = list.map((r) => (r.id === SINGLE_ROUND_ID ? { ...r, id: saved?.id ?? null } : r));
      }
      races.replaceRounds(race.id, list, now());
      results?.recomputeRace(race.id);
      return send(res, 200, roundsJson(race));
    },

    discards({ res, race, body }) {
      const v = validateDiscards(body);
      if (!v.ok) return err(res, 422, 'invalid_input', v.message);
      return send(res, 200, roundsJson(races.setDiscards(race.id, v.value.discards, now())));
    },

    roundResult({ res, race, body, m }) {
      const entry = races.getEntry(m[2]);
      if (!entry || entry.raceId !== race.id) return err(res, 404, 'not_found', '参加が見つかりません');
      const cur = roundsWithResults(race, races.entriesOf(race.id)).find((x) => x.round.id === m[1])?.round;
      if (!cur) return err(res, 404, 'not_found', 'レースの区切りが見つかりません');
      const v = validateRoundResult(body, cur);
      if (!v.ok) return err(res, 422, 'invalid_input', v.message);
      const round = cur.id === SINGLE_ROUND_ID ? saveSingle(race) : cur;
      races.setRoundResult(round.id, entry.id, v.value);
      if (v.value.code === null) results?.recomputeEntry(entry.id);
      return send(res, 200, roundsJson(race));
    },

    addPenalty({ res, race, body }) {
      const v = validatePenalty(body, race);
      if (!v.ok) return err(res, 422, 'invalid_input', v.message);
      const entry = races.getEntry(v.value.entryId);
      if (!entry || entry.raceId !== race.id) return err(res, 422, 'invalid_input', 'entryId がこのレースの参加ではありません');
      const p = races.insertManualPenalty({ raceId: race.id, ...v.value, now: now() });
      return send(res, 201, penaltyJson(p));
    },

    cancelPenalty({ res, race, m }) {
      if (!races.cancelPenalty(race.id, m[1], now())) return err(res, 404, 'not_found', 'ペナルティが見つかりません');
      return res.writeHead(204, { 'cache-control': 'no-store' }).end();
    },

    // ---- 動画 ----
    listVideos({ res, me, race, blocked }) {
      const entries = races.entriesOf(race.id);
      const canManage = manageOf(me, race);
      const out = [];
      for (const s of races.sharedVideos(race.id)) {
        const v = videos.get(s.videoId);
        if (!v || !PLAYABLE.includes(v.status) || hiddenVideo(blocked, v, s)) continue;
        out.push({
          id: v.id, durationS: v.durationS, recordedAt: v.recordedAt, offsetMs: v.offsetMs, sharedAt: s.sharedAt,
          entryId: entries.find((e) => e.userId === s.sharedByUserId)?.id ?? null,
          isMine: s.sharedByUserId === me.userId, canDelete: s.sharedByUserId === me.userId || canManage,
        });
      }
      return send(res, 200, { videos: out });
    },

    shareVideo({ res, me, race, body }) {
      const b = validateVideoShare(body);
      if (!b.ok) return err(res, 422, 'invalid_input', b.message);
      const v = videos.get(b.value.videoId);
      if (!v || v.uploaderUserId !== me.userId) return err(res, 404, 'not_found', '動画が見つかりません'); // 自分が上げた動画だけ
      if (!PLAYABLE.includes(v.status)) return err(res, 409, 'not_ready', 'アップロードが終わっていない動画は共有できません');
      races.shareVideo({ raceId: race.id, videoId: v.id, userId: me.userId, now: now() });
      const s = races.getSharedVideo(race.id, v.id);
      const entry = races.entryOf(race.id, me.userId);
      return send(res, 201, {
        id: v.id, durationS: v.durationS, recordedAt: v.recordedAt, offsetMs: v.offsetMs, sharedAt: s.sharedAt,
        entryId: entry?.id ?? null, isMine: true, canDelete: true,
      });
    },

    unshareVideo({ res, me, race, m }) {
      const s = races.getSharedVideo(race.id, m[1]);
      if (!s) return err(res, 404, 'not_found', '動画が見つかりません');
      if (s.sharedByUserId !== me.userId && !manageOf(me, race)) return err(res, 403, 'forbidden', '共有をやめられるのは、共有した人か、レースの作成者・主催組織の管理者だけです');
      races.unshareVideo(race.id, s.videoId);
      return res.writeHead(204, { 'cache-control': 'no-store' }).end();
    },

    streamVideo({ res, race, m, blocked }) {
      const v = playableShared(race, m[1], blocked);
      if (!v) return err(res, 404, 'not_found', '動画が見つかりません');
      return streamer.stream(res, v, `/api/races/${race.id}/videos/${v.id}/media`);
    },

    mediaVideo({ req, res, race, m, blocked }) {
      const v = playableShared(race, m[1], blocked);
      if (!v) return err(res, 404, 'not_found', '動画が見つかりません');
      return streamer.media(req, res, v);
    },
  };
  const NEEDS_VIDEOS = new Set(['listVideos', 'shareVideo', 'unshareVideo', 'streamVideo', 'mediaVideo']);

  return async function racesRoute(req, res, ctx) {
    const { path, method } = ctx;
    if (path !== '/api/races' && !path.startsWith('/api/races/')) return false;
    let hit = null; let m = null;
    for (const [meth, re, name] of ROUTES) {
      if (meth !== method) continue;
      m = re.exec(path);
      if (m) { hit = name; break; }
    }
    if (!hit) return false;
    if (!races || !accounts || (NEEDS_VIDEOS.has(hit) && !videos)) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
    const subject = ctx.getSubject();
    if (subject?.orgForbidden) { err(res, 403, 'org_forbidden', '所属していない組織です'); return true; }
    const me = subject?.kind === 'user' ? subject : null;
    if (!me) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
    const seg = (m ?? []).slice(1).map(dec); // 壊れた % エスケープ(null)は、どれにも当たらない ID として扱う

    let body;
    if (WITH_BODY.has(hit)) {
      body = await readBody(req, res, hit === 'putOps' ? OPS_BODY_MAX : undefined);
      if (body === undefined) return true;
      if (accounts.isGone(me.userId)) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; } // 本文を待つ間に退会した
    }

    const blocked = blockedOf(ctx);
    let race = null;
    if (hit !== 'list' && hit !== 'create') {
      const raw = seg[0] == null ? null : races.get(seg[0]);
      // 読めないレース・ブロックした人が作ったレースは、無いレースと同じ 404。
      if (!raw || !canRead(me, raw) || blocked.has(raw.createdByUserId)) { err(res, 404, 'not_found', 'レースが見つかりません'); return true; }
      race = raw;
      const deny = (message) => { err(res, 403, 'forbidden', message); return true; };
      if (MANAGE.has(hit) && !manageOf(me, race)) return deny('レースを変えられるのは、作成者か主催組織の管理者だけです');
      if (PROCEED.has(hit) && !ops.canOperate(me, race) && !manageOf(me, race)) return deny('レースを進められるのは、作成者か運営、主催組織の管理者だけです');
      if (OPERATE.has(hit) && !ops.canOperate(me, race)) return deny('運営の操作ができるのは、作成者か運営だけです');
      if (CREATOR.has(hit) && !ops.isCreator(me, race)) return deny('運営を登録できるのは、レースを作った人だけです');
    }
    // 2 つ目の ID(参加・ペナルティ・動画)が壊れた % エスケープなら、どれにも当たらない ID にする。
    const mm = [null, ...(seg.length > 1 ? seg.slice(1).map((s) => s ?? '') : [])];
    await H[hit]({ req, res, me, race, body, m: mm, blocked });
    return true;
  };
}

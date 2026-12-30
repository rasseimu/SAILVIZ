// server/routes/progressBoard.js
// 練習進捗(Web)の 1 画面分(023)。部員それぞれの目標と、反省・コメントを返す。
//   GET /api/orgs/:orgId/progress-board → { me: userId,
//     goals: [{ id, userId, date, text, shared, comments: [返信] }],                     date の新しい順
//     items: [{ id, userIds, kind: note|comment, date, text, attributes, author: { userId, name }, createdAt, canDelete, shared, comments: [返信] }] }
//   返信: { id, author: { userId, name }, text, attributes, createdAt, canEdit, canDelete }(古い順)
// goals・note は、部員に見せたもの(org_id がこの組織)と、自分だけに書いた自分の分(shared: false)。
// items の comment は、組織の練習日・記録・動画に付いたコメントのうち主体が読めるもの。userIds は、宛先の人(無ければ書いた人)で、今も部員の人。
// items は date の新しい順、同じ日は書いた時刻の新しい順。書く・消すのは /api/comments(targetType: note・goal・comment)。
//   GET /api/orgs/:orgId/progress-days(アプリの反省タブ)→ { days: [{ date, goals: [項目], items: [項目] }] }。自分の分だけ(2026-12-30 利用者決定)
//     Web の自分のタブと同じ材料を、同じ関数(src/progressboard.js・src/progressstore.js)で日ごとにまとめたもの。
//     上の goals・items に、練習に入っている以前の目標・課題・発見(読める反省だけ)と、自分の反省の一覧(reflection-feed。ほかの組織と個人の練習日の分も)を足す。
//     項目: { key, src: app|old, tag(コメント・課題・発見か ''), text, kinds, shared, author, speed, done, comments: [{ id|null, name, text, ts, kinds, canEdit, canDelete, ai }] }
//     src: app の items には entry(reflection-feed の 1 件と同じ形)、goals には targetId を付ける。
// 組織の部員(ログインアカウント)だけ。ほかは 404、未ログイン・共有ログインは 401。ブロックした人が書いたものは出さない。
import { send } from './http.js';
import { err } from './jsonApi.js';
import { createCommentJson } from './comments.js';
import { memo, createDayFor } from '../commentDay.js';
import { blockedOf } from '../blocking.js';
import { goalTargetId, boardOwners } from '../domain/progressBoard.js';
import { filterProject, filterProgressRead, buildReflectionIndex } from '../domain/compatAccess.js';
import { rosterForSubject } from '../orgMembers.js';
import { createRaceReadable } from '../raceAccess.js';
import { summarize } from '../../src/progressstore.js';
import { buildDays } from '../../src/progressboard.js';

const PATH = /^\/api\/orgs\/([^/]+)\/progress-(board|days)$/;
const FEED_BATCH = 100;
const dec = (s) => { try { return decodeURIComponent(s); } catch { return ''; } };
const desc = (a, b) => (a < b ? 1 : a > b ? -1 : 0);

export function createProgressBoardRoute({ comments, calendar, access, accounts, races = null, store = null, legacyMembers = [] }) {
  const jsonFor = accounts ? createCommentJson(accounts) : null;
  const canReadRaceOf = createRaceReadable(races);

  // 練習に入っている以前の目標・課題・発見(summarize の形)。読めるのは互換 API(GET /api/reflections・overlays/progress)と同じ範囲。
  async function loadOld(subject, orgId) {
    if (typeof store?.readReflectionsWithAccess !== 'function') return summarize([], {});
    const scoped = { ...subject, activeOrgId: orgId };
    const seen = new Map(); // 同じ ID の反省は 1 回だけ(Web と同じ)
    for (const { id } of store.listProjects()) {
      let found;
      try { found = store.readReflectionsWithAccess(id); } catch { continue; } // 壊れた練習は飛ばす
      if (found.access.orgId !== orgId) continue;
      for (const r of filterProject(scoped, found.project, found.access)?.reflections ?? []) {
        if (r && !seen.has(r.id ?? r)) seen.set(r.id ?? r, r);
      }
    }
    const progress = filterProgressRead(scoped, await store.readOverlay('progress'), buildReflectionIndex(store.listReflectionAccess()));
    return summarize([...seen.values()], progress);
  }

  return async function progressBoardRoute(req, res, ctx) {
    const m = PATH.exec(ctx.path);
    if (!m || ctx.method !== 'GET') return false;
    if (!comments || !calendar || !access || !accounts) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
    const subject = ctx.getSubject();
    if (subject?.orgForbidden) { err(res, 403, 'org_forbidden', '所属していない組織です'); return true; }
    if (subject?.kind !== 'user') { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
    const orgId = dec(m[1]);
    const me = subject.userId;
    if (!accounts.getOrg(orgId) || !accounts.isMember(orgId, me)) { err(res, 404, 'not_found', '組織が見つかりません'); return true; }

    const blocked = blockedOf(ctx);
    const members = new Set(accounts.listMembers(orgId).map((x) => x.user_id));
    const { toJson } = jsonFor(subject);
    const { dayFor, practiceDateOf } = createDayFor(subject, access);
    const readable = memo((key, c) => !!access.comment(subject, c));
    const visible = (c) => !blocked.has(c.authorUserId)
      && readable(c.targetType === 'note' ? c.id : `${c.targetType}:${c.targetId}`, c)
      && !(c.targetType === 'video' && blocked.has(access.video(subject, c.targetId)?.uploaderUserId));

    const replies = new Map(); // 'goal:<対象>'・'comment:<対象>' → 返信
    const roots = [];
    for (const c of comments.listForBoard({ orgId, userId: me })) {
      if (blocked.has(c.authorUserId)) continue;
      if (c.targetType !== 'goal' && c.targetType !== 'comment') { roots.push(c); continue; }
      const key = `${c.targetType}:${c.targetId}`;
      const { id, author, text, attributes, createdAt, canEdit, canDelete } = toJson(c);
      if (!replies.has(key)) replies.set(key, []);
      replies.get(key).push({ id, author: { userId: author.userId, name: author.name }, text, attributes, createdAt, canEdit, canDelete });
    }

    const goals = calendar.listGoalsForBoard({ orgId, userId: me })
      .filter((g) => !blocked.has(g.userId) && members.has(g.userId))
      .map((g) => {
        const id = goalTargetId(g.userId, g.date);
        const shared = g.orgId === orgId;
        return { id, userId: g.userId, date: g.date, text: g.text, shared, comments: shared ? replies.get(`goal:${id}`) ?? [] : [] };
      });

    const wantDays = m[2] === 'days';
    const items = [];
    const entries = new Map(); // コメントの ID → 反省の一覧と同じ形の 1 件(progress-days だけ)
    const raceOf = memo((id) => {
      const race = races?.get(id) ?? null;
      return race && canReadRaceOf(subject, race) && !blocked.has(race.createdByUserId) ? { id: race.id, name: race.name } : null;
    });
    if (wantDays) {
      const inOrg = new Set(roots.map((c) => c.id));
      for (let before = null; ;) {
        const batch = comments.listFeed({ userId: me, before, limit: FEED_BATCH });
        for (const c of batch) if (!inOrg.has(c.id)) roots.push(c);
        if (batch.length < FEED_BATCH) break;
        const last = batch[batch.length - 1];
        before = { createdAt: last.createdAt, id: last.id };
      }
    }
    for (const c of roots) {
      // ほかの組織・個人の練習日の分(progress-days の自分の一覧)は、自分のところにだけ出す。
      const outside = c.orgId !== orgId;
      const userIds = boardOwners(c).filter((id) => (outside ? id === me : members.has(id)));
      if (!userIds.length || !visible(c)) continue;
      const note = c.targetType === 'note';
      const json = toJson(c);
      const { id, text, attributes, author, createdAt, canDelete } = json;
      if (wantDays) {
        const day = dayFor(c);
        entries.set(id, {
          ...json, practiceDate: practiceDateOf(c),
          day: day ? { id: day.id, orgId: day.org_id ?? null, date: day.date } : null,
          race: c.raceId == null ? null : raceOf(c.raceId),
        });
      }
      items.push({
        id, userIds, kind: note ? 'note' : 'comment', date: practiceDateOf(c), text, attributes,
        author: { userId: author.userId, name: author.name }, createdAt,
        canDelete: note ? c.authorUserId === me : canDelete, // 反省を消せるのは本人だけ
        shared: c.orgId != null, comments: replies.get(`comment:${id}`) ?? [],
      });
    }
    items.sort((a, b) => desc(a.date, b.date) || b.createdAt - a.createdAt || desc(a.id, b.id));
    if (!wantDays) { send(res, 200, { me, goals, items }); return true; }

    const roster = rosterForSubject(accounts, subject, orgId, legacyMembers);
    const hidden = new Set(roster.filter((x) => blocked.has(x.id)).map((x) => x.fullName));
    const labels = new Map(roster.map((x) => [x.fullName, x.displayName]));
    const old = await loadOld(subject, orgId);
    const mine = roster.find((x) => x.id === me)?.fullName;
    const reply = (src) => (c) => ({
      id: src === 'app' ? c.id : null,
      name: c.ai ? 'AI' : src === 'app' ? c.name : labels.get(c.author) ?? c.author ?? '',
      text: c.text, ts: c.ts, kinds: c.kinds, canEdit: src === 'app' && c.canEdit, canDelete: src === 'app' && c.canDelete, ai: !!c.ai,
    });
    const shownOld = (c) => !hidden.has(c.author) && !blocked.has(c.byUserId) && !blocked.has(c.authorUserId);
    const item = (i) => ({
      key: i.key, src: i.src, tag: i.tag ?? '', text: i.text, kinds: i.kinds ?? [], shared: i.shared,
      author: i.author ?? '', speed: Number.isFinite(i.speed) ? i.speed : null, done: !!i.done,
      comments: (i.src === 'app' ? i.comments : i.comments.filter(shownOld)).map(reply(i.src)),
    });
    send(res, 200, {
      days: buildDays({
        board: { me, goals: goals.filter((g) => g.userId === me), items: items.filter((i) => i.userIds.includes(me)).map((i) => ({ ...i, userIds: [me] })) },
        old: { byMember: mine != null && old.byMember[mine] ? { [mine]: old.byMember[mine] } : {} }, roster,
      }).map((d) => ({
        date: d.date,
        goals: d.goals.map((g) => ({ ...item(g), ...(g.src === 'app' ? { targetId: g.id } : {}) })),
        items: d.items.map((i) => ({ ...item(i), ...(i.src === 'app' ? { entry: entries.get(i.id) } : {}) })),
      })),
    });
    return true;
  };
}

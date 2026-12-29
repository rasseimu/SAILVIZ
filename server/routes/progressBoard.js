// server/routes/progressBoard.js
// 練習進捗(Web)の 1 画面分(023)。部員それぞれの目標と、反省・コメントを返す。
//   GET /api/orgs/:orgId/progress-board → { me: userId,
//     goals: [{ id, userId, date, text, shared, comments: [返信] }],                     date の新しい順
//     items: [{ id, userIds, kind: note|comment, date, text, attributes, author: { userId, name }, createdAt, canDelete, shared, comments: [返信] }] }
//   返信: { id, author: { userId, name }, text, attributes, createdAt, canEdit, canDelete }(古い順)
// goals・note は、部員に見せたもの(org_id がこの組織)と、自分だけに書いた自分の分(shared: false)。
// items の comment は、組織の練習日・記録・動画に付いたコメントのうち主体が読めるもの。userIds は、宛先の人(無ければ書いた人)で、今も部員の人。
// items は date の新しい順、同じ日は書いた時刻の新しい順。書く・消すのは /api/comments(targetType: note・goal・comment)。
// 組織の部員(ログインアカウント)だけ。ほかは 404、未ログイン・共有ログインは 401。ブロックした人が書いたものは出さない。
import { send } from './http.js';
import { err } from './jsonApi.js';
import { createCommentJson } from './comments.js';
import { memo, createDayFor } from '../commentDay.js';
import { blockedOf } from '../blocking.js';
import { goalTargetId, boardOwners } from '../domain/progressBoard.js';

const PATH = /^\/api\/orgs\/([^/]+)\/progress-board$/;
const dec = (s) => { try { return decodeURIComponent(s); } catch { return ''; } };
const desc = (a, b) => (a < b ? 1 : a > b ? -1 : 0);

export function createProgressBoardRoute({ comments, calendar, access, accounts }) {
  const jsonFor = accounts ? createCommentJson(accounts) : null;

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
    const { practiceDateOf } = createDayFor(subject, access);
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

    const items = [];
    for (const c of roots) {
      const userIds = boardOwners(c).filter((id) => members.has(id));
      if (!userIds.length || !visible(c)) continue;
      const note = c.targetType === 'note';
      const { id, text, attributes, author, createdAt, canDelete } = toJson(c);
      items.push({
        id, userIds, kind: note ? 'note' : 'comment', date: practiceDateOf(c), text, attributes,
        author: { userId: author.userId, name: author.name }, createdAt,
        canDelete: note ? c.authorUserId === me : canDelete, // 反省を消せるのは本人だけ
        shared: c.orgId === orgId, comments: replies.get(`comment:${id}`) ?? [],
      });
    }
    items.sort((a, b) => desc(a.date, b.date) || b.createdAt - a.createdAt || desc(a.id, b.id));
    send(res, 200, { me, goals, items });
    return true;
  };
}

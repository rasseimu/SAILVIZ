// server/routes/goals.js
// アプリ向け API のうち、大会と組織の目標(016)。
//   GET    /api/me/events            自分の大会 { events: [{ id, name, eventDate, venue, pinned }] }(eventDate の昇順)
//   POST   /api/me/events            { name, eventDate, venue?, pinned? } → 201 で 1 件。1 人 200 件まで(超えたら 409)
//   PATCH  /api/me/events/:id        送ったキーだけ変える → 1 件。他人の大会・無い大会は 404
//   DELETE /api/me/events/:id        → 204。他人の大会・無い大会は 404
//   GET    /api/orgs/:orgId/goal     { goal, startDate, weeks, canEdit }(組織の部員だけ。ほかは 404)
//   PUT    /api/orgs/:orgId/goal     { goal, startDate?, weeks? }(組織の管理者か、立場が coach の部員だけ。権限なしの部員は 403)
// 個人の目標の期間は routes/me.js の /api/me/roadmap。エラーは { error: { code, message } }。
// 読めない対象は 404、未ログインは 401、本文を待つ間に退会していたら 401。
import { send } from './http.js';
import { err, readJson } from './jsonApi.js';
import { validateEventCreate, validateEventPatch, validateOrgGoal, EVENTS_PER_USER } from '../domain/goals.js';

const dec = (s) => { try { return decodeURIComponent(s); } catch { return null; } };

export function createGoalsRoute({ goals, accounts, now = () => Date.now() }) {
  // 本文(JSON)を読む。読めなければ応答を送って undefined。
  const body = async (req, res) => {
    try { return await readJson(req); } catch (e) {
      if (e.code === 'too_large') err(res, 413, 'too_large', '本文が大きすぎます');
      else err(res, 422, 'invalid_input', 'JSON を読めません');
      return undefined;
    }
  };

  // ---- /api/me/events ----
  async function eventsRoute(req, res, ctx, id) {
    const { method } = ctx;
    const collection = id === null;
    const allowed = collection ? ['GET', 'POST'] : ['PATCH', 'DELETE'];
    if (!allowed.includes(method)) return false;
    if (!goals || !accounts) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
    const subject = ctx.getSubject();
    if (subject?.orgForbidden) { err(res, 403, 'org_forbidden', '所属していない組織です'); return true; }
    const me = subject?.kind === 'user' ? subject : null;
    if (!me) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }

    if (collection && method === 'GET') { send(res, 200, { events: goals.listEvents(me.userId) }); return true; }
    if (!collection && method === 'DELETE') {
      if (!goals.deleteEvent(me.userId, id)) { err(res, 404, 'not_found', '大会が見つかりません'); return true; }
      res.writeHead(204).end();
      return true;
    }

    const b = await body(req, res);
    if (b === undefined) return true;
    if (accounts.isGone(me.userId)) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; } // 本文を待つ間に退会した
    if (collection) { // POST
      const v = validateEventCreate(b);
      if (!v.ok) { err(res, 422, 'invalid_input', v.message); return true; }
      const r = goals.createEvent({ userId: me.userId, ...v.value, now: now() });
      if (!r.ok) { err(res, 409, 'event_limit_reached', `登録できる大会は 1 人あたり ${EVENTS_PER_USER} 件までです`); return true; }
      send(res, 201, r.event);
      return true;
    }
    // PATCH。他人の大会・無い大会は、本文の良し悪しより先に 404 にする(本文の検査結果で他人の大会の有無を探れないように)。
    if (!goals.getEvent(me.userId, id)) { err(res, 404, 'not_found', '大会が見つかりません'); return true; }
    const v = validateEventPatch(b);
    if (!v.ok) { err(res, 422, 'invalid_input', v.message); return true; }
    const ev = goals.updateEvent(me.userId, id, v.value, now());
    if (!ev) { err(res, 404, 'not_found', '大会が見つかりません'); return true; }
    send(res, 200, ev);
    return true;
  }

  // ---- /api/orgs/:orgId/goal ----
  // 部員か(組織が無い・部員でないなら null)と、書けるか(管理者か coach)。
  const accessOf = (orgId, userId) => {
    if (!accounts.getOrg(orgId) || !accounts.isMember(orgId, userId)) return null;
    return { canEdit: accounts.isOrgAdmin(orgId, userId) || accounts.getUser(userId)?.account_kind === 'coach' };
  };
  async function orgGoalRoute(req, res, ctx, orgId) {
    const { method } = ctx;
    if (method !== 'GET' && method !== 'PUT') return false;
    if (!goals || !accounts) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
    const subject = ctx.getSubject();
    const me = subject?.kind === 'user' ? subject : null;
    if (!me) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
    const notFound = () => { err(res, 404, 'not_found', '組織が見つかりません'); return true; };
    const forbidden = () => { err(res, 403, 'forbidden', '組織の目標を変えられるのは、管理者かコーチだけです'); return true; };
    if (orgId === null) return notFound();
    let acc = accessOf(orgId, me.userId);
    if (!acc) return notFound();
    if (method === 'GET') { send(res, 200, { ...goals.getOrgGoal(orgId), canEdit: acc.canEdit }); return true; }

    if (!acc.canEdit) return forbidden();
    const b = await body(req, res);
    if (b === undefined) return true;
    if (accounts.isGone(me.userId)) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; } // 本文を待つ間に退会した
    acc = accessOf(orgId, me.userId); // 待つ間に部員でなくなった・立場が変わった場合
    if (!acc) return notFound();
    if (!acc.canEdit) return forbidden();
    const v = validateOrgGoal(b);
    if (!v.ok) { err(res, 422, 'invalid_input', v.message); return true; }
    const g = goals.putOrgGoal(orgId, v.value);
    if (!g) return notFound();
    send(res, 200, { ...g, canEdit: true });
    return true;
  }

  return async function goalsRoute(req, res, ctx) {
    const { path } = ctx;
    if (path === '/api/me/events') return eventsRoute(req, res, ctx, null);
    let m = /^\/api\/me\/events\/([^/]+)$/.exec(path);
    if (m) return eventsRoute(req, res, ctx, dec(m[1]) ?? ''); // 壊れた % エスケープは、どの大会にも当たらない ID('')として 404
    m = /^\/api\/orgs\/([^/]+)\/goal$/.exec(path);
    if (m) return orgGoalRoute(req, res, ctx, dec(m[1]));
    return false;
  };
}

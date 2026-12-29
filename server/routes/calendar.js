// server/routes/calendar.js
// アプリ向け API のうち、ホームのカレンダーと、練習日ごとの本人の目標(022)。
//   GET    /api/orgs/:orgId/calendar-days       { days: [{ id, kind: practice|race, date, name, venue, note }] }(date の昇順)
//   POST   /api/orgs/:orgId/calendar-days       { kind, dates: [...], name?, venue?, note? } → 201 { days }(入れた日。もう練習がある日は重ねない)
//   PATCH  /api/orgs/:orgId/calendar-days/:id   { kind?, date?, name?, venue?, note? } → 1 件。移した先にもう練習があれば 409 day_taken
//   DELETE /api/orgs/:orgId/calendar-days/:id   → 204
//   /api/me/calendar-days(/:id)                 同じ形の、本人だけのカレンダー(組織に入っていない人が使う)
//   GET    /api/me/practice-goals               { goals: [{ date, text }] }(date の昇順)
//   PUT    /api/me/practice-goals/:date         { text, orgId? }(空は消す。orgId の組織の部員に見せる。無ければ本人だけ。023) → { date, text }
// 組織のカレンダーは、部員なら誰でも読み書きできる(2026-12-28 の決定)。部員でなければ 404。目標の一覧は本人の分だけ(部員に見せた分は routes/progressBoard.js)。
// 未ログインは 401、本文を待つ間に退会・退部していたら 401・404。エラーは { error: { code, message } }。
import { send } from './http.js';
import { err, readJson } from './jsonApi.js';
import { isYmd } from '../domain/goals.js';
import {
  validateCalendarCreate, validateCalendarPatch, validatePracticeGoal, calendarNext, CALENDAR_DAYS_MAX,
} from '../domain/calendar.js';

const dec = (s) => { try { return decodeURIComponent(s); } catch { return ''; } }; // 壊れた % は、どれにも当たらない ID

export function createCalendarRoute({ calendar, accounts, now = () => Date.now() }) {
  const body = async (req, res) => {
    try { return await readJson(req); } catch (e) {
      if (e.code === 'too_large') err(res, 413, 'too_large', '本文が大きすぎます');
      else err(res, 422, 'invalid_input', 'JSON を読めません');
      return undefined;
    }
  };
  const invalid = (res, message) => { err(res, 422, 'invalid_input', message); return true; };
  const unauthorized = (res) => { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; };

  // ログインした本人。だめなら応答を送って null。
  const userOf = (res, ctx) => {
    if (!calendar || !accounts) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return null; }
    const subject = ctx.getSubject();
    if (subject?.kind !== 'user') { unauthorized(res); return null; }
    return subject;
  };

  async function daysRoute(req, res, ctx, orgId, id) {
    const { method } = ctx;
    if (!(id === null ? ['GET', 'POST'] : ['PATCH', 'DELETE']).includes(method)) return false;
    const me = userOf(res, ctx);
    if (!me) return true;
    const scope = orgId === null ? { userId: me.userId } : { orgId };
    const allowed = () => orgId === null || (!!accounts.getOrg(orgId) && accounts.isMember(orgId, me.userId));
    const noOrg = () => { err(res, 404, 'not_found', '組織が見つかりません'); return true; };
    const noDay = () => { err(res, 404, 'not_found', '予定が見つかりません'); return true; };
    if (!allowed()) return noOrg();

    if (method === 'GET') { send(res, 200, { days: calendar.list(scope) }); return true; }
    if (method === 'DELETE') {
      if (!calendar.remove(scope, id)) return noDay();
      res.writeHead(204).end();
      return true;
    }
    if (id !== null && !calendar.get(scope, id)) return noDay();
    const b = await body(req, res);
    if (b === undefined) return true;
    if (accounts.isGone(me.userId)) return unauthorized(res);
    if (!allowed()) return noOrg();

    if (method === 'POST') {
      const v = validateCalendarCreate(b);
      if (!v.ok) return invalid(res, v.message);
      const days = calendar.add(scope, { ...v.value, byUserId: me.userId, now: now() });
      if (!days) { err(res, 409, 'calendar_limit_reached', `予定は ${CALENDAR_DAYS_MAX} 件までです`); return true; }
      send(res, 201, { days });
      return true;
    }
    const v = validateCalendarPatch(b);
    if (!v.ok) return invalid(res, v.message);
    const cur = calendar.get(scope, id);
    if (!cur) return noDay(); // 本文を待つ間に消えた
    const next = calendarNext(cur, v.value);
    if (!next.ok) return invalid(res, next.message);
    const r = calendar.update(scope, id, next.value, now());
    if (!r.ok && r.code === 'taken') { err(res, 409, 'day_taken', 'その日には、もう練習が入っています'); return true; }
    if (!r.ok) return noDay();
    send(res, 200, r.day);
    return true;
  }

  async function goalsRoute(req, res, ctx, date) {
    if (ctx.method !== (date === null ? 'GET' : 'PUT')) return false;
    const me = userOf(res, ctx);
    if (!me) return true;
    if (date === null) { send(res, 200, { goals: calendar.listGoals(me.userId) }); return true; }
    if (!isYmd(date)) return invalid(res, '日付は YYYY-MM-DD にしてください');
    const b = await body(req, res);
    if (b === undefined) return true;
    if (accounts.isGone(me.userId)) return unauthorized(res);
    const v = validatePracticeGoal(b);
    if (!v.ok) return invalid(res, v.message);
    const { text, orgId } = v.value;
    if (orgId !== null && (!accounts.getOrg(orgId) || !accounts.isMember(orgId, me.userId))) { err(res, 404, 'not_found', '組織が見つかりません'); return true; }
    send(res, 200, calendar.putGoal(me.userId, date, text, now(), orgId));
    return true;
  }

  return async function calendarRoute(req, res, ctx) {
    let m = /^\/api\/me\/practice-goals(?:\/([^/]+))?$/.exec(ctx.path);
    if (m) return goalsRoute(req, res, ctx, m[1] === undefined ? null : dec(m[1]));
    m = /^\/api\/(?:me|orgs\/([^/]+))\/calendar-days(?:\/([^/]+))?$/.exec(ctx.path);
    if (m) return daysRoute(req, res, ctx, m[1] === undefined ? null : dec(m[1]), m[2] === undefined ? null : dec(m[2]));
    return false;
  };
}

// server/routes/practiceDays.js
// アプリ向け API のうち練習日の器(Phase 4。設計書 §7)。
//   GET   /api/practice-days?scope=mine|org|public   [{id, date, name, orgId, sessionCount, reflectionCount, videoCount, commentCount, boatCount, venue}](date の新しい順)
//     件数は主体が読めるものだけ: videoCount=読める動画(組織の部員だけ)、commentCount=練習日(その組織の部員・個人の持ち主だけ)・読める記録・読める動画のコメント(ログインした
//     アカウントだけ。コメントを読めない主体は 0)、boatCount=読める記録の艇番の種類数、venue=読める記録の航跡の範囲の中心 {lat, lon}(無ければ null)。
//     航跡は範囲(tracks.bounds)だけ読み、点列は読まない。コメントはまとめて数える(コメントの数によらず問い合わせは一定)。
//   GET   /api/practice-days/:id                     {practiceDay: {id, date, name, orgId, webState}, sessions, reflections}
//   GET   /api/practice-days/:id/analysis            {boats, vmg}(読める記録の風軸・タック/ジャイブ・VMG。形は domain/dayAnalysis.js)
//   GET   /api/race-records?scope=mine|public        [{id, ownerUserId, raceDate, title, venue, sessionCount}](raceDate の新しい順)
//   GET   /api/race-records/:id                      {raceRecord: {id, ownerUserId, raceDate, title, venue}, sessions}
//   (レース記録はログインした人だけが読める(policy の 'race')。未ログインは、mine が 401、public(既定)は空の一覧、1 件は 404)
//   PATCH /api/practice-days/:id                     {webState} → {practiceDay}(注釈・表示設定。送ったキーだけ上書き)
// 器の中身(セッション・反省・動画)の絞り込みは practiceAccess.js(domain/comments.js の readableInDay。コメント・通報と同じ規則)。
// 見える中身が無い器は「無い」扱い(一覧に出さない・404)。ただし器の組織のメンバーと、組織なしの器の持ち主本人には、中身が空でも器を見せる。
// 練習日は、mine・org が要ログイン(401)、public と 1 件は未ログインでも読める。エラーは { error: { code, message } }。
import { send } from './http.js';
import { err, readJson } from './jsonApi.js';
import { sessionJson } from './sessions.js';
import { canRead, isMemberOfOrg } from '../domain/policy.js';
import { boatCount, venueCenter } from '../domain/comments.js';

const SCOPES = ['mine', 'org', 'public'];
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const parseWs = (day) => {
  try { const v = JSON.parse(day.web_state); return isObj(v) ? v : {}; } catch { return {}; }
};
const dayJson = (day) => ({ id: day.id, date: day.date, name: day.legacy_name ?? null, orgId: day.org_id ?? null, webState: parseWs(day) });

export function createPracticeDaysRoute({ app, sessions, access, comments = null, analyzeDay = null, now = () => Date.now() }) {
  return async function practiceDaysRoute(req, res, ctx) {
    const { path, method } = ctx;
    const isRace = path === '/api/race-records' || path.startsWith('/api/race-records/');
    if (!isRace && path !== '/api/practice-days' && !path.startsWith('/api/practice-days/')) return false;
    if (!app || !sessions || !access) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
    const subject = ctx.getSubject();
    if (subject?.orgForbidden) { err(res, 403, 'org_forbidden', '所属していない組織です'); return true; }
    const me = subject?.kind === 'user' ? subject : null;

    if (isRace) {
      if (method !== 'GET') return false;
      // レース記録には乗員の名前が入るので、読めるかはレースの記録と同じ規則。
      const readable = canRead(subject, { kind: 'race' });
      if (path === '/api/race-records') {
        const scope = new URL(req.url, 'http://localhost').searchParams.get('scope') || 'public';
        if (scope !== 'mine' && scope !== 'public') { err(res, 422, 'invalid_input', 'scope は mine・public のどれかです'); return true; }
        if (scope === 'mine' && !me) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
        send(res, 200, readable ? app.listRaceRecords(scope === 'mine' ? { ownerUserId: me.userId } : {}) : []);
        return true;
      }
      const rm = /^\/api\/race-records\/([^/]+)$/.exec(path);
      if (!rm) return false;
      let rid;
      try { rid = decodeURIComponent(rm[1]); } catch { err(res, 404, 'not_found', 'レース記録が見つかりません'); return true; }
      const got = readable ? app.raceRecordWithSessions(rid) : null;
      if (!got) { err(res, 404, 'not_found', 'レース記録が見つかりません'); return true; }
      const r = got.raceRecord;
      send(res, 200, {
        raceRecord: { id: r.id, ownerUserId: r.owner_user_id ?? null, raceDate: r.race_date, title: r.title ?? null, venue: r.venue ?? null },
        sessions: got.sessions.map((s) => sessionJson(sessions, s)),
      });
      return true;
    }

    // 器の中身のうち主体に見えるものと、器そのものを見せてよいか。見せられなければ null。
    const visibleDay = (pdId) => access.day(subject, pdId);

    if (path === '/api/practice-days') {
      if (method !== 'GET') return false;
      const scope = new URL(req.url, 'http://localhost').searchParams.get('scope') || 'mine';
      if (!SCOPES.includes(scope)) { err(res, 422, 'invalid_input', 'scope は mine・org・public のどれかです'); return true; }
      if (scope !== 'public' && !me) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
      const orgId = me?.activeOrgId ?? null;
      if (scope === 'org' && !orgId) { send(res, 200, []); return true; }
      const days = [];
      for (const day of app.listDays({ scope, userId: me?.userId ?? null, orgId })) {
        const v = visibleDay(day.id);
        if (v) days.push({ day, v });
      }
      // 件数: 記録の航跡の範囲とコメントの数を、一覧の全部まとめて引く(1 日ずつ・1 件ずつ引かない)。
      const sessionIds = days.flatMap(({ v }) => v.sessions.map((s) => s.id));
      const bounds = sessions.boundsOf(sessionIds);
      const counted = me && comments // コメントを読めるのはログインしたアカウントだけ
        ? comments.countByTargets({ day: days.filter(({ v }) => v.dayComments).map(({ day }) => day.id), session: sessionIds, video: days.flatMap(({ v }) => v.videos.map((x) => x.id)) })
        : new Map();
      const countOf = (type, ids) => ids.reduce((n, id) => n + (counted.get(`${type}:${id}`) ?? 0), 0);
      const out = days.map(({ day, v }) => ({
        id: day.id, date: day.date, name: day.legacy_name ?? null, orgId: day.org_id ?? null,
        sessionCount: v.sessions.length, reflectionCount: v.reflections.length,
        videoCount: v.videos.length,
        commentCount: countOf('day', v.dayComments ? [day.id] : []) + countOf('session', v.sessions.map((s) => s.id)) + countOf('video', v.videos.map((x) => x.id)),
        boatCount: boatCount(v.sessions),
        venue: venueCenter(v.sessions.map((s) => bounds.get(s.id) ?? null)),
      }));
      send(res, 200, out);
      return true;
    }

    const m = /^\/api\/practice-days\/([^/]+)(\/analysis)?$/.exec(path);
    if (!m || (method !== 'GET' && (method !== 'PATCH' || m[2]))) return false;
    const notFound = () => err(res, 404, 'not_found', '練習日が見つかりません');
    let pdId;
    try { pdId = decodeURIComponent(m[1]); } catch { notFound(); return true; }

    if (method === 'GET') {
      const v = visibleDay(pdId);
      if (!v) { notFound(); return true; }
      if (m[2]) {
        if (!analyzeDay) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
        send(res, 200, analyzeDay(v.sessions.filter((s) => s.status === 'finalized')));
        return true;
      }
      send(res, 200, {
        practiceDay: dayJson(v.day),
        sessions: v.sessions.map((s) => sessionJson(sessions, s)),
        reflections: v.reflections.map((r) => app.reflectionJson(r)),
      });
      return true;
    }

    // PATCH: 器の組織のメンバー、または組織なしの器の持ち主本人だけ(読めれば 403、読めなければ 404)。
    if (!me) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
    const v = visibleDay(pdId);
    if (!v) { notFound(); return true; }
    const { day } = v;
    const can = isMemberOfOrg(subject, day.org_id) || (day.org_id == null && day.owner_user_id === me.userId);
    if (!can) { err(res, 403, 'forbidden', 'この練習日を変える権限がありません'); return true; }
    let b;
    try { b = await readJson(req); } catch (e) {
      if (e.code === 'too_large') { err(res, 413, 'too_large', '本文が大きすぎます'); return true; }
      err(res, 422, 'invalid_input', 'JSON を読めません'); return true;
    }
    if (!isObj(b) || !isObj(b.webState)) { err(res, 422, 'invalid_input', 'webState はオブジェクトです'); return true; }
    const updated = app.patchDayWebState(day.id, b.webState, now());
    if (!updated) { notFound(); return true; } // 読んだ後に器が消えた
    send(res, 200, { practiceDay: dayJson(updated) });
    return true;
  };
}

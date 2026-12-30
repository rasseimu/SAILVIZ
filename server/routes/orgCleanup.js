// server/routes/orgCleanup.js
// 契約が終わった組織の、上限を超えた分を消す予定(運営者だけ。それ以外の人には 404)。
//   GET  /api/operator/cleanups → { cleanups: [{ orgId, orgName, endsAt, deleteAt, usedBytes, keepBytes, remove:{videos,photos,bytes}, noticed, decision }] }
//   POST /api/operator/cleanups/:orgId { decision:'delete'|'wait', endsAt, deleteAt } → { ok: true } / 409(予定が変わった)
import { send } from './http.js';
import { err, readJson } from './jsonApi.js';

const PATH_RE = /^\/api\/operator\/cleanups(?:\/([^/]+))?$/;

export function createOrgCleanupRoute({ cleanup = null, accounts }) {
  return async function orgCleanupRoute(req, res, ctx) {
    const m = PATH_RE.exec(ctx.path);
    if (!m || ctx.method !== (m[1] ? 'POST' : 'GET')) return false;
    const me = ctx.getSubject();
    if (me?.kind !== 'user') { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
    if (!cleanup || !cleanup.isOperator(accounts.getUser(me.userId))) { err(res, 404, 'not_found', 'ページが見つかりません'); return true; }
    if (!m[1]) { send(res, 200, { cleanups: cleanup.list() }); return true; }
    let orgId;
    try { orgId = decodeURIComponent(m[1]); } catch { err(res, 404, 'not_found', '予定が見つかりません'); return true; }
    const b = await readJson(req);
    if (b?.decision !== 'delete' && b?.decision !== 'wait') { err(res, 400, 'invalid_input', '「予定どおり消す」か「待つ」を選んでください'); return true; }
    if (!cleanup.decide(orgId, b)) { err(res, 409, 'changed', '予定が変わりました。画面を読み込み直してください'); return true; }
    send(res, 200, { ok: true });
    return true;
  };
}

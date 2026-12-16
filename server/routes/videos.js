// server/routes/videos.js
// 練習動画 API(Phase 6)。
//   PATCH /api/videos/:id/target  { targetSessionId }  撮影対象を手動で決める(同じ組織・同じ練習日の艇か null)
//     → { video: { id, targetSessionId, targetConfidence, targetSource, alsoInShot } }。組織のメンバーのみ。
// エラーは { error: { code, message } }。処理したら true、対象外なら false。
import { send } from './http.js';
import { err, readJson } from './jsonApi.js';
import { isMemberOfOrg } from '../domain/policy.js';

const TARGET_RE = /^\/api\/videos\/([^/]+)\/target$/;

export function createVideosRoute({ videos, sessions }) {
  return async function videosRoute(req, res, ctx) {
    const m = TARGET_RE.exec(ctx.path);
    if (!m || ctx.method !== 'PATCH') return false;
    if (!videos || !sessions) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
    const subject = ctx.getSubject();
    if (subject?.kind !== 'user') { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
    let id;
    try { id = decodeURIComponent(m[1]); } catch { err(res, 404, 'not_found', '動画が見つかりません'); return true; }
    const v = videos.get(id);
    if (!v || !isMemberOfOrg(subject, v.orgId)) { err(res, 404, 'not_found', '動画が見つかりません'); return true; }
    let b;
    try { b = await readJson(req); } catch { err(res, 422, 'invalid_input', 'JSON を読めません'); return true; }
    const sid = b.targetSessionId;
    if (sid !== null && typeof sid !== 'string') { err(res, 422, 'invalid_input', 'targetSessionId が正しくありません'); return true; }
    if (sid !== null && !sessions.listByOrgDate(v.orgId, v.practiceDate).some((s) => s.id === sid)) {
      err(res, 422, 'invalid_input', '同じ練習日の艇ではありません'); return true;
    }
    const u = videos.setTarget(v.id, {
      targetSessionId: sid, confidence: sid === null ? 'none' : 'high', alsoInShot: [],
      source: 'manual', filmedFromSessionId: v.filmedFromSessionId,
    });
    send(res, 200, {
      video: {
        id: u.id, targetSessionId: u.targetSessionId, targetConfidence: u.targetConfidence,
        targetSource: u.targetSource, alsoInShot: u.alsoInShot,
      },
    });
    return true;
  };
}

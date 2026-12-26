// server/routes/orgPractice.js
// 組織の練習日ごとの艇・動画・時間窓(Phase 6。アプリの動画アップロード・アーカイブ用)。
//   GET /api/orgs/:orgId/practice/:date/sessions → [{ id, role, boatNo, crew:[{userId,name}], startedMs, endedMs, visibility }]
//   GET /api/orgs/:orgId/practice/:date/videos   → [{ id, originalName, recordedAt, endAt, durationS, offsetMs, status, ..., canDelete }](recordedAt 順。canDelete は DELETE /api/videos/:id が通る人か)
//   GET /api/orgs/:orgId/practice/:date/window   → { startMs, endMs }(その日の finalized 全セッションの最小開始・最大終了。無ければ null)
//   GET /api/orgs/:orgId/practice/:date/ranking  → [{ sessionId, boatNo, topSpeedKn, topAtMs, topEndMs, avgSailingKn, distanceM }](最高速の降順。公開範囲が通る sailing のみ)
//     Web の艇(started_ms が null)だけ、その器の Web 版の切り取り範囲と軌跡の除外区間を反映する(speedRanking.rankingInput)。
//   GET /api/orgs/:orgId/practice/:date/analysis → { boats: [{ sessionId, wind, maneuvers }], vmg }(風軸・タック/ジャイブ・VMG。Web 版の画面と同じ計算。形は domain/dayAnalysis.js。公開範囲が通る sailing のみ)
// :date は YYYY-MM-DD(違えば 422)。組織のメンバーでなければ 404。未ログインは 401。
// sessions は canRead が通るものだけ。window は時刻だけなので公開範囲を見ない。
// videos は uploading・failed を出さず、archiving は ready として返す。ブロック(017)した人がアップロードした動画は出さない(ctx.getBlocked)。エラーは { error: { code, message } }。
import { send } from './http.js';
import { err } from './jsonApi.js';
import { sessionTarget } from './sessions.js';
import { rankDay, rankingInput } from '../domain/speedRanking.js';
import { canRead, isMemberOfOrg } from '../domain/policy.js';
import { canDeleteVideo } from '../domain/videoDelete.js';
import { blockedOf } from '../blocking.js';

const RE = /^\/api\/orgs\/([^/]+)\/practice\/([^/]+)\/(sessions|videos|window|ranking|analysis)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function createOrgPracticeRoute({ sessions, videos, analyzeDay = null }) {
  return async function orgPracticeRoute(req, res, ctx) {
    const m = RE.exec(ctx.path);
    if (!m) return false;
    if (ctx.method !== 'GET') return false;
    if (!sessions || !videos) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
    const subject = ctx.getSubject();
    if (subject?.kind !== 'user') { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
    let orgId; let date;
    try { orgId = decodeURIComponent(m[1]); date = decodeURIComponent(m[2]); } catch { err(res, 404, 'not_found', '組織が見つかりません'); return true; }
    if (!isMemberOfOrg(subject, orgId)) { err(res, 404, 'not_found', '組織が見つかりません'); return true; }
    if (!DATE_RE.test(date)) { err(res, 422, 'invalid_input', 'date は YYYY-MM-DD です'); return true; }

    const rows = sessions.listByOrgDate(orgId, date);
    if (m[3] === 'window') {
      const starts = rows.map((s) => s.started_ms).filter((v) => v != null);
      const ends = rows.map((s) => s.ended_ms).filter((v) => v != null);
      send(res, 200, {
        startMs: starts.length ? Math.min(...starts) : null,
        endMs: ends.length ? Math.max(...ends) : null,
      });
      return true;
    }
    if (m[3] === 'ranking') {
      // 器ごとの切り取り範囲(1 リクエスト内で器ごとに1回だけ読む)。アプリの艇には使わないので読まない。
      const cropCache = new Map();
      const cropOf = (pdId) => {
        if (!pdId) return null;
        if (!cropCache.has(pdId)) cropCache.set(pdId, sessions.cropStateOf?.(pdId) ?? null);
        return cropCache.get(pdId);
      };
      const boats = rows
        .filter((s) => (s.role ?? 'sailing') !== 'safety' && canRead(subject, sessionTarget(sessions, s)))
        .map((s) => ({
          sessionId: s.id, boatNo: s.boat_no ?? '',
          ...rankingInput(s, sessions.track(s.id), s.started_ms == null ? cropOf(s.practice_day_id) : null),
        }));
      send(res, 200, rankDay(boats));
      return true;
    }
    if (m[3] === 'analysis') {
      if (!analyzeDay) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
      send(res, 200, analyzeDay(rows.filter((s) => canRead(subject, sessionTarget(sessions, s)))));
      return true;
    }
    if (m[3] === 'sessions') {
      send(res, 200, rows.filter((s) => canRead(subject, sessionTarget(sessions, s))).map((s) => ({
        id: s.id,
        role: s.role ?? 'sailing',
        boatNo: s.boat_no ?? '',
        crew: sessions.crewOf(s.id).map((c) => ({ userId: c.userId, name: c.name })),
        startedMs: s.started_ms ?? null,
        endedMs: s.ended_ms ?? null,
        visibility: s.visibility,
      })));
      return true;
    }
    const admin = !!ctx.accounts?.isOrgAdmin?.(orgId, subject.userId);
    const blocked = blockedOf(ctx);
    send(res, 200, videos.listByDay(orgId, date)
      .filter((v) => v.status !== 'failed' && v.status !== 'uploading' && !blocked.has(v.uploaderUserId))
      .map((v) => ({
        id: v.id,
        originalName: v.originalName,
        recordedAt: v.recordedAt,
        endAt: v.recordedAt + v.durationS * 1000 + v.offsetMs,
        durationS: v.durationS,
        offsetMs: v.offsetMs,
        status: v.status === 'archiving' ? 'ready' : v.status,
        targetSessionId: v.targetSessionId,
        targetConfidence: v.targetConfidence,
        targetSource: v.targetSource,
        alsoInShot: v.alsoInShot,
        filmedFromSessionId: v.filmedFromSessionId,
        uploaderUserId: v.uploaderUserId,
        canDelete: canDeleteVideo(subject, v, { isOrgAdmin: admin }),
      })));
    return true;
  };
}

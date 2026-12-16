// server/routes/videos.js
// 練習動画 API(Phase 6)。
//   PATCH /api/videos/:id/target  { targetSessionId }  撮影対象を手動で決める(同じ組織・同じ練習日の艇か null)
//     → { video: { id, targetSessionId, targetConfidence, targetSource, alsoInShot } }。組織のメンバーのみ。
//   POST /api/videos  { orgId, practiceDate, originalName, recordedAt, durationS, sizeBytes }
//     → { video, uploadId, partSize, parts:[{partNumber,url}] }(R2 への直接アップロード用の署名付き URL。同じ動画の再登録は不足分だけ)
//   GET  /api/videos/:id/parts    → { done:[partNumber], parts:[{partNumber,url}] }(不足分のみ。アップロードした本人だけ)
//   POST /api/videos/:id/complete → { video }(R2 の parts 一覧から確定 → ready → 撮影対象の判定。本人だけ)
//   R2 未設定は 503 video_storage_unavailable。
// エラーは { error: { code, message } }。処理したら true、対象外なら false。
import { randomUUID } from 'node:crypto';
import { send } from './http.js';
import { err, readJson } from './jsonApi.js';
import { isMemberOfOrg } from '../domain/policy.js';

const TARGET_RE = /^\/api\/videos\/([^/]+)\/target$/;
const UPLOAD_RE = /^\/api\/videos\/([^/]+)\/(parts|complete)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const PART_SIZE = 8 * 1024 * 1024;
const MAX_PARTS = 10_000; // S3 互換の上限

const partCount = (sizeBytes) => Math.ceil(sizeBytes / PART_SIZE);
const keyOf = (v) => v.r2Key;
// アプリへ返す動画(R2 のキー・アップロード ID は出さない)。
const videoJson = (v) => ({
  id: v.id, orgId: v.orgId, practiceDate: v.practiceDate, originalName: v.originalName, recordedAt: v.recordedAt,
  durationS: v.durationS, sizeBytes: v.sizeBytes, offsetMs: v.offsetMs, status: v.status,
  targetSessionId: v.targetSessionId, targetConfidence: v.targetConfidence, targetSource: v.targetSource, alsoInShot: v.alsoInShot,
});

export function createVideosRoute({ videos, sessions, r2, putExpiresS = 43_200, onVideoReady = () => {}, log = console.error }) {
  const urlsFor = (v, uploadId, numbers) => numbers.map((n) => ({ partNumber: n, url: r2.presignPart(keyOf(v), uploadId, n, putExpiresS) }));
  const missingOf = async (v) => {
    const done = new Set((await r2.listParts(keyOf(v), v.r2UploadId)).map((p) => p.partNumber));
    const all = Array.from({ length: partCount(v.sizeBytes) }, (_, i) => i + 1);
    return { done: all.filter((n) => done.has(n)), missing: all.filter((n) => !done.has(n)) };
  };

  // POST /api/videos
  async function create(req, res, ctx, subject) {
    let b;
    try { b = await readJson(req); } catch { err(res, 422, 'invalid_input', 'JSON を読めません'); return; }
    if (typeof b.orgId !== 'string' || !isMemberOfOrg(subject, b.orgId)) { err(res, 404, 'not_found', '組織が見つかりません'); return; }
    if (!r2) { err(res, 503, 'video_storage_unavailable', '動画の保存先が設定されていません'); return; }
    const okName = typeof b.originalName === 'string' && b.originalName.length > 0 && b.originalName.length <= 255;
    if (!okName || typeof b.practiceDate !== 'string' || !DATE_RE.test(b.practiceDate)
      || !Number.isInteger(b.recordedAt) || b.recordedAt <= 0
      || typeof b.durationS !== 'number' || !Number.isFinite(b.durationS) || b.durationS < 0
      || !Number.isInteger(b.sizeBytes) || b.sizeBytes <= 0 || partCount(b.sizeBytes) > MAX_PARTS) {
      err(res, 422, 'invalid_input', '動画の情報が正しくありません'); return;
    }
    const dup = videos.findDup({ orgId: b.orgId, uploaderUserId: subject.userId, originalName: b.originalName, recordedAt: b.recordedAt });
    if (dup) {
      if (dup.status !== 'uploading' || !dup.r2UploadId) { send(res, 200, { video: videoJson(dup), uploadId: null, partSize: PART_SIZE, parts: [] }); return; }
      const { missing } = await missingOf(dup);
      send(res, 200, { video: videoJson(dup), uploadId: dup.r2UploadId, partSize: PART_SIZE, parts: urlsFor(dup, dup.r2UploadId, missing) });
      return;
    }
    const id = randomUUID();
    const r2Key = `videos/${b.orgId}/${b.practiceDate}/${id}`;
    const uploadId = await r2.createMultipart(r2Key);
    const v = videos.create({
      id, orgId: b.orgId, practiceDate: b.practiceDate, uploaderUserId: subject.userId, originalName: b.originalName,
      recordedAt: b.recordedAt, durationS: b.durationS, sizeBytes: b.sizeBytes, storage: 'r2', r2Key, r2UploadId: uploadId,
      status: 'uploading', createdAt: ctx.now(),
    });
    const all = Array.from({ length: partCount(v.sizeBytes) }, (_, i) => i + 1);
    send(res, 200, { video: videoJson(v), uploadId, partSize: PART_SIZE, parts: urlsFor(v, uploadId, all) });
  }

  // GET /api/videos/:id/parts, POST /api/videos/:id/complete(アップロードした本人だけ)
  async function upload(res, kind, v) {
    if (!r2) { err(res, 503, 'video_storage_unavailable', '動画の保存先が設定されていません'); return; }
    if (kind === 'parts') {
      if (v.status !== 'uploading' || !v.r2UploadId) { err(res, 409, 'not_uploading', 'アップロード中の動画ではありません'); return; }
      const { done, missing } = await missingOf(v);
      send(res, 200, { done, parts: urlsFor(v, v.r2UploadId, missing) });
      return;
    }
    if (v.status === 'ready') { send(res, 200, { video: videoJson(v) }); return; } // 再送は成功扱い
    if (v.status !== 'uploading' || !v.r2UploadId) { err(res, 409, 'not_uploading', 'アップロード中の動画ではありません'); return; }
    // ETag はクライアントの申告ではなく R2 の一覧から取る。
    const parts = await r2.listParts(keyOf(v), v.r2UploadId);
    const have = new Set(parts.map((p) => p.partNumber));
    const n = partCount(v.sizeBytes);
    if (parts.length !== n || !Array.from({ length: n }, (_, i) => i + 1).every((i) => have.has(i))) {
      err(res, 409, 'upload_incomplete', '送り終わっていない部分があります'); return;
    }
    // 署名付き URL は長さを縛れないので、R2 に載った大きさが申告(sizeBytes)どおりかを確かめる。
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    const sizesOk = sorted.every((p, i) => p.size === (i < n - 1 ? PART_SIZE : v.sizeBytes - PART_SIZE * (n - 1)));
    if (!sizesOk) { err(res, 409, 'upload_size_mismatch', '送られた大きさが申告と合いません'); return; }
    await r2.complete(keyOf(v), v.r2UploadId, parts);
    videos.setStatus(v.id, 'uploading', 'ready', { r2UploadId: null });
    // 撮影対象の判定。失敗しても完了は成功のまま(あとの再判定で拾える)。
    try { await onVideoReady(v.id); } catch (e) { log(`[videos] onVideoReady failed for ${v.id}: ${e?.name ?? 'Error'}`); }
    send(res, 200, { video: videoJson(videos.get(v.id)) });
  }

  return async function videosRoute(req, res, ctx) {
    const isCreate = ctx.path === '/api/videos' && ctx.method === 'POST';
    const up = UPLOAD_RE.exec(ctx.path);
    const tm = TARGET_RE.exec(ctx.path);
    if (!isCreate && !(up && ((up[2] === 'parts' && ctx.method === 'GET') || (up[2] === 'complete' && ctx.method === 'POST')))
      && !(tm && ctx.method === 'PATCH')) return false;
    if (!videos || (tm && !sessions)) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
    const subject = ctx.getSubject();
    if (subject?.kind !== 'user') { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
    if (isCreate) { await create(req, res, ctx, subject); return true; }
    let id;
    try { id = decodeURIComponent((up || tm)[1]); } catch { err(res, 404, 'not_found', '動画が見つかりません'); return true; }
    const v = videos.get(id);
    if (!v || !isMemberOfOrg(subject, v.orgId)) { err(res, 404, 'not_found', '動画が見つかりません'); return true; }
    if (up) {
      if (v.uploaderUserId !== subject.userId) { err(res, 404, 'not_found', '動画が見つかりません'); return true; }
      await upload(res, up[2], v);
      return true;
    }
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

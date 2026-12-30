// server/routes/videos.js
// 練習動画 API(Phase 6)。
//   PATCH /api/videos/:id/target  { targetSessionId }  撮影対象を手動で決める(同じ組織・同じ練習日の艇か null)
//     → { video: { id, targetSessionId, targetConfidence, targetSource, alsoInShot } }。組織のメンバーのみ。
//   POST /api/videos  { orgId, practiceDate, originalName, recordedAt, durationS, sizeBytes }
//     → { video, uploadId, partSize, parts:[{partNumber,url}] }(R2 への直接アップロード用の署名付き URL。同じ動画の再登録は不足分だけ)
//   POST /api/videos/:id/restart  { sizeBytes, durationS } → POST /api/videos と同じ形(parts は全部)。古いマルチパートを捨てて作り直す。本人だけ・uploading のみ(他は 409 not_uploading)
//   R2 のマルチパートが消えていたら、dup 登録と /parts は 409 upload_lost(アプリは /restart で作り直す)
//   GET  /api/videos/:id/parts    → { done:[partNumber], parts:[{partNumber,url}] }(不足分のみ。アップロードした本人だけ)
//   POST /api/videos/:id/complete → { video }(R2 の parts 一覧から確定 → ready → 撮影対象の判定。本人だけ)
//   組織の保存容量の上限(025)に収まらない新しい動画・作り直しは 409 storage_full(送りかけの続きは受け付ける)。
//   R2 未設定は 503 video_storage_unavailable。
//   (stream・media は、ブロック(017)した人がアップロードした動画なら 404。ctx.getBlocked)
//   GET  /api/videos/:id/stream   → ready/archiving は { url: 署名付き GET, expiresAt }、archived は { url: '/api/videos/:id/media', expiresAt: null }、他は 409
//   GET  /api/videos/:id/media    → archived の動画を Drive から Range 付きで中継(206/200)。Drive 未設定は 503
//   PATCH /api/videos/:id { offsetMs }  → { video }(整数・|offsetMs| ≤ 600000。組織のメンバーなら誰でも。撮影対象を判定し直す)
//   DELETE /api/videos/:id → { ok: true }(アップロードした本人、またはその組織の管理者。他のメンバーは 403 forbidden、組織外・無い・消え済みは 404)。
//     削除待ち(video_purges)への登録と行の削除を 1 トランザクションでしてから応答し、R2 の実体は応答のあとで消す(失敗しても 200。夜間ジョブが拾う)。Drive の写しは消さない。
// エラーは { error: { code, message } }。処理したら true、対象外なら false。
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { send } from './http.js';
import { err, readJson } from './jsonApi.js';
import { isMemberOfOrg } from '../domain/policy.js';
import { canDeleteVideo } from '../domain/videoDelete.js';
import { blockedOf } from '../blocking.js';

const TARGET_RE = /^\/api\/videos\/([^/]+)\/target$/;
const UPLOAD_RE = /^\/api\/videos\/([^/]+)\/(parts|complete|restart)$/;
const STREAM_RE = /^\/api\/videos\/([^/]+)\/(stream|media)$/;
const ITEM_RE = /^\/api\/videos\/([^/]+)$/;
const MAX_OFFSET_MS = 600_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const PART_SIZE = 8 * 1024 * 1024;
const MAX_PARTS = 10_000; // S3 互換の上限

const partCount = (sizeBytes) => Math.ceil(sizeBytes / PART_SIZE);
const validSize = (n) => Number.isInteger(n) && n > 0 && partCount(n) <= MAX_PARTS;
const validDuration = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const keyOf = (v) => v.r2Key;
// アプリへ返す動画(R2 のキー・アップロード ID は出さない)。
const videoJson = (v) => ({
  id: v.id, orgId: v.orgId, practiceDate: v.practiceDate, originalName: v.originalName, recordedAt: v.recordedAt,
  durationS: v.durationS, sizeBytes: v.sizeBytes, offsetMs: v.offsetMs, status: v.status,
  targetSessionId: v.targetSessionId, targetConfidence: v.targetConfidence, targetSource: v.targetSource, alsoInShot: v.alsoInShot,
});

// 動画の再生まわり(再生用の URL・Drive の中継)。練習動画の API(下)と、レースに共有した動画(routes/races.js)が同じ処理を使う。
// 呼び出し側が、その動画を読めるかを確かめてから呼ぶ。archived の動画の URL は mediaUrl(既定は /api/videos/:id/media)。
export function createVideoStreamer({ r2, drive = null, getExpiresS = 7200, now = Date.now, log = console.error }) {
  // GET /api/videos/:id/stream → 再生用の URL。fresh は R2 の署名付き GET、archived はサーバ経由(/media)。
  function stream(res, v, mediaUrl = `/api/videos/${v.id}/media`) {
    if (v.status === 'ready' || v.status === 'archiving') {
      if (!r2) { err(res, 503, 'video_storage_unavailable', '動画の保存先が設定されていません'); return; }
      send(res, 200, { url: r2.presignGet(keyOf(v), getExpiresS), expiresAt: now() + getExpiresS * 1000 });
      return;
    }
    if (v.status === 'archived') { send(res, 200, { url: mediaUrl, expiresAt: null }); return; }
    err(res, 409, 'not_playable', '再生できる状態ではありません');
  }

  // GET /api/videos/:id/media → Drive の動画を Range 付きで中継(本文は溜めずに流す)。
  async function media(req, res, v) {
    if (v.status !== 'archived' || !v.driveFileId) { err(res, 409, 'not_playable', '再生できる状態ではありません'); return; }
    if (!drive) { err(res, 503, 'video_storage_unavailable', '動画の保存先が設定されていません'); return; }
    // クライアントが待っている間に切れたら、Drive への要求も止める(await の前に登録する)。
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    let up;
    try { up = await drive.getRange(v.driveFileId, req.headers.range ?? null, { signal: ac.signal }); } catch (e) {
      if (e?.name === 'AbortError' || ac.signal.aborted) return;
      throw e;
    }
    if (res.destroyed) { up.body?.cancel().catch(() => {}); return; }
    if (up.status !== 200 && up.status !== 206) {
      log(`[videos] media upstream ${up.status} for ${v.id}`);
      up.body?.cancel().catch(() => {});
      if (up.status === 416) {
        const cr = up.headers.get('content-range');
        send(res, 416, { error: { code: 'range_not_satisfiable', message: '動画を取得できません' } }, cr ? { 'content-range': cr } : undefined);
      } else err(res, 502, 'bad_gateway', '動画を取得できません');
      return;
    }
    const h = { 'accept-ranges': up.headers.get('accept-ranges') ?? 'bytes' };
    for (const k of ['content-type', 'content-length', 'content-range']) { const x = up.headers.get(k); if (x) h[k] = x; }
    res.writeHead(up.status, h);
    if (!up.body) { res.end(); return; }
    const src = Readable.fromWeb(up.body);
    src.on('error', (e) => { log(`[videos] media stream failed for ${v.id}: ${e?.name ?? 'Error'}`); res.destroy(); });
    res.on('close', () => src.destroy());
    src.pipe(res);
  }

  return { stream, media };
}

export function createVideosRoute({ videos, sessions, r2, drive = null, getExpiresS = 7200, now = Date.now, putExpiresS = 43_200, onVideoReady = () => {}, onOffsetChanged = () => {}, onDeleted = () => {}, quota = null, log = console.error }) {
  const { stream, media } = createVideoStreamer({ r2, drive, getExpiresS, now, log });
  const urlsFor = (v, uploadId, numbers) => numbers.map((n) => ({ partNumber: n, url: r2.presignPart(keyOf(v), uploadId, n, putExpiresS) }));
  const missingOf = async (v) => {
    const done = new Set((await r2.listParts(keyOf(v), v.r2UploadId)).map((p) => p.partNumber));
    const all = Array.from({ length: partCount(v.sizeBytes) }, (_, i) => i + 1);
    return { done: all.filter((n) => done.has(n)), missing: all.filter((n) => !done.has(n)) };
  };

  // いまもその組織のメンバー(退会で消えた・脱退した人ではない)。accounts が無い(テスト)ときは署名時の主体を信じる。
  const stillMember = (ctx, subject, orgId) => {
    const a = ctx.accounts;
    if (!a?.getUser) return true;
    const u = a.getUser(subject.userId);
    return !!u && u.deleted_at == null && a.isMember(orgId, subject.userId);
  };

  // 組織の容量に収まらなければ 409 を返して true(管理者へも知らせる)。
  const refuseFull = (res, orgId) => {
    quota.notify(orgId, { refused: true });
    err(res, 409, 'storage_full', '組織の保存容量が足りません。要らない動画や写真を消すか、組織の管理者に伝えてください');
  };
  const overQuota = (res, orgId, sizeBytes) => {
    if (!quota || quota.fits(orgId, sizeBytes)) return false;
    refuseFull(res, orgId);
    return true;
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
      || !validDuration(b.durationS) || !validSize(b.sizeBytes)) {
      err(res, 422, 'invalid_input', '動画の情報が正しくありません'); return;
    }
    const dup = videos.findDup({ orgId: b.orgId, uploaderUserId: subject.userId, originalName: b.originalName, recordedAt: b.recordedAt });
    if (dup) {
      if (dup.status !== 'uploading' || !dup.r2UploadId) { send(res, 200, { video: videoJson(dup), uploadId: null, partSize: PART_SIZE, parts: [] }); return; }
      let missing;
      try { ({ missing } = await missingOf(dup)); } catch (e) {
        if (e?.code !== 'NoSuchUpload') throw e;
        err(res, 409, 'upload_lost', 'アップロードをやり直してください'); return;
      }
      send(res, 200, { video: videoJson(dup), uploadId: dup.r2UploadId, partSize: PART_SIZE, parts: urlsFor(dup, dup.r2UploadId, missing) });
      return;
    }
    if (overQuota(res, b.orgId, b.sizeBytes)) return;
    const id = randomUUID();
    const r2Key = `videos/${b.orgId}/${b.practiceDate}/${id}.mp4`; // 拡張子が要る(AVPlayer)
    const uploadId = await r2.createMultipart(r2Key);
    // 開始の途中で退会・脱退していたら、作ったマルチパートを捨てて 404(行は作らない)。捨てられなければ削除待ちへ。
    if (!stillMember(ctx, subject, b.orgId)) {
      await r2.abortMultipart(r2Key, uploadId).catch(() => { videos.addPurge({ videoId: id, r2Key, r2UploadId: uploadId, nowMs: ctx.now() }); onDeleted(id); });
      err(res, 404, 'not_found', '組織が見つかりません'); return;
    }
    // 待っている間に、ほかの動画で埋まっていないか(ここから行を作るまで await しない)。
    if (quota && !quota.fits(b.orgId, b.sizeBytes)) {
      await r2.abortMultipart(r2Key, uploadId).catch(() => { videos.addPurge({ videoId: id, r2Key, r2UploadId: uploadId, nowMs: ctx.now() }); onDeleted(id); });
      refuseFull(res, b.orgId); return;
    }
    const v = videos.create({
      id, orgId: b.orgId, practiceDate: b.practiceDate, uploaderUserId: subject.userId, originalName: b.originalName,
      recordedAt: b.recordedAt, durationS: b.durationS, sizeBytes: b.sizeBytes, storage: 'r2', r2Key, r2UploadId: uploadId,
      status: 'uploading', createdAt: ctx.now(),
    });
    const all = Array.from({ length: partCount(v.sizeBytes) }, (_, i) => i + 1);
    send(res, 200, { video: videoJson(v), uploadId, partSize: PART_SIZE, parts: urlsFor(v, uploadId, all) });
  }

  // POST /api/videos/:id/restart { sizeBytes, durationS }: 古いマルチパートを捨てて、同じキーで作り直す。
  async function restart(req, res, v) {
    let b;
    try { b = await readJson(req); } catch { err(res, 422, 'invalid_input', 'JSON を読めません'); return; }
    if (!validSize(b.sizeBytes) || !validDuration(b.durationS)) { err(res, 422, 'invalid_input', '動画の情報が正しくありません'); return; }
    if (v.status !== 'uploading') { err(res, 409, 'not_uploading', 'アップロード中の動画ではありません'); return; }
    if (quota && !quota.fitsRestart(v.orgId, v.id, b.sizeBytes)) { refuseFull(res, v.orgId); return; }
    try {
      if (v.r2UploadId) await r2.abortMultipart(keyOf(v), v.r2UploadId);
    } catch (e) {
      log(`[videos] abortMultipart failed for ${v.id}: ${e?.code ?? e?.name ?? 'Error'}`);
      err(res, 502, 'bad_gateway', '動画の保存先に接続できません'); return;
    }
    const uploadId = await r2.createMultipart(keyOf(v));
    // 待っている間に、ほかの動画で埋まっていないか(ここから行を直すまで await しない)。行は残るので、空いたらやり直せる。
    if (quota && videos.get(v.id) && !quota.fitsRestart(v.orgId, v.id, b.sizeBytes)) {
      await r2.abortMultipart(keyOf(v), uploadId).catch((e) => log(`[videos] abortMultipart failed for ${v.id}: ${e?.code ?? e?.name ?? 'Error'}`));
      refuseFull(res, v.orgId); return;
    }
    if (!videos.restartUpload(v.id, { r2UploadId: uploadId, sizeBytes: b.sizeBytes, durationS: b.durationS, nowMs: now() })) {
      // 間に確定された、または消された(まれ)。作ったマルチパートは捨てる。
      const gone = !videos.get(v.id);
      await r2.abortMultipart(keyOf(v), uploadId).catch(() => {
        // 動画の行が無いなら誰も後始末しない。削除待ちへ入れて、夜間ジョブに任せる。
        if (gone) { videos.addPurge({ videoId: v.id, r2Key: keyOf(v), r2UploadId: uploadId, nowMs: Date.now() }); onDeleted(v.id); }
      });
      if (gone) err(res, 404, 'not_found', '動画が見つかりません');
      else err(res, 409, 'not_uploading', 'アップロード中の動画ではありません');
      return;
    }
    const u = videos.get(v.id);
    const all = Array.from({ length: partCount(u.sizeBytes) }, (_, i) => i + 1);
    send(res, 200, { video: videoJson(u), uploadId, partSize: PART_SIZE, parts: urlsFor(u, uploadId, all) });
  }

  // GET /api/videos/:id/parts, POST /api/videos/:id/complete(アップロードした本人だけ)
  async function upload(req, res, kind, v) {
    if (!r2) { err(res, 503, 'video_storage_unavailable', '動画の保存先が設定されていません'); return; }
    if (kind === 'restart') { await restart(req, res, v); return; }
    if (kind === 'parts') {
      if (v.status !== 'uploading' || !v.r2UploadId) { err(res, 409, 'not_uploading', 'アップロード中の動画ではありません'); return; }
      let r;
      try { r = await missingOf(v); } catch (e) {
        if (e?.code !== 'NoSuchUpload') throw e;
        err(res, 409, 'upload_lost', 'アップロードをやり直してください'); return;
      }
      const { done, missing } = r;
      send(res, 200, { done, parts: urlsFor(v, v.r2UploadId, missing) });
      return;
    }
    if (v.status === 'ready') { send(res, 200, { video: videoJson(v) }); return; } // 再送は成功扱い
    if (v.status !== 'uploading' || !v.r2UploadId) { err(res, 409, 'not_uploading', 'アップロード中の動画ではありません'); return; }
    try {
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
    } catch (e) {
      if (e?.code !== 'NoSuchUpload') throw e;
      // 前の complete が R2 では通ったが応答が失われた(マルチパートはもう無い)。
      // できあがったオブジェクトが申告どおりの大きさなら確定、違えば 409(作り直してもらう)。
      const obj = await r2.head(keyOf(v));
      if (!videos.get(v.id)) { err(res, 404, 'not_found', '動画が見つかりません'); return; }
      if (!obj || obj.size !== v.sizeBytes) { err(res, 409, 'upload_lost', 'アップロードをやり直してください'); return; }
    }
    if (!videos.setStatus(v.id, 'uploading', 'ready', { r2UploadId: null }) && !videos.get(v.id)) {
      // 確定の最中に消された。削除の後始末より後にオブジェクトができた可能性があるので、もう一度消す。
      await r2.del(keyOf(v)).catch((e) => log(`[videos] r2 del after racing delete failed for ${v.id}: ${e?.name ?? 'Error'}`));
      err(res, 404, 'not_found', '動画が見つかりません'); return;
    }
    // 撮影対象の判定。失敗しても完了は成功のまま(あとの再判定で拾える)。
    try { await onVideoReady(v.id); } catch (e) { log(`[videos] onVideoReady failed for ${v.id}: ${e?.name ?? 'Error'}`); }
    quota?.notify(v.orgId);
    const done = videos.get(v.id);
    if (!done) { err(res, 404, 'not_found', '動画が見つかりません'); return; }
    send(res, 200, { video: videoJson(done) });
  }

  // PATCH /api/videos/:id { offsetMs } → { video }。ずれが変わると窓が動くので撮影対象を判定し直す。
  async function patchOffset(req, res, v) {
    let b;
    try { b = await readJson(req); } catch { err(res, 422, 'invalid_input', 'JSON を読めません'); return; }
    if (!Number.isInteger(b.offsetMs) || Math.abs(b.offsetMs) > MAX_OFFSET_MS) { err(res, 422, 'invalid_input', 'offsetMs が正しくありません'); return; }
    if (!videos.setOffset(v.id, b.offsetMs)) { err(res, 404, 'not_found', '動画が見つかりません'); return; }
    try { await onOffsetChanged(v.id); } catch (e) { log(`[videos] onOffsetChanged failed for ${v.id}: ${e?.name ?? 'Error'}`); }
    const u = videos.get(v.id);
    if (!u) { err(res, 404, 'not_found', '動画が見つかりません'); return; }
    send(res, 200, { video: videoJson(u) });
  }

  // DELETE /api/videos/:id
  function remove(res, ctx, subject, v) {
    const admin = !!ctx.accounts?.isOrgAdmin?.(v.orgId, subject.userId);
    if (!canDeleteVideo(subject, v, { isOrgAdmin: admin })) { err(res, 403, 'forbidden', 'この動画を削除する権限がありません'); return; }
    if (!videos.deleteWithPurge(v.id, ctx.now())) { err(res, 404, 'not_found', '動画が見つかりません'); return; }
    send(res, 200, { ok: true });
    quota?.notify(v.orgId); // 80% を下回ったら、次の知らせを送れるようにする
    try { onDeleted(v.id); } catch (e) { log(`[videos] onDeleted failed for ${v.id}: ${e?.name ?? 'Error'}`); }
  }

  return async function videosRoute(req, res, ctx) {
    const isCreate = ctx.path === '/api/videos' && ctx.method === 'POST';
    const up = UPLOAD_RE.exec(ctx.path);
    const tm = TARGET_RE.exec(ctx.path);
    const sm = ctx.method === 'GET' ? STREAM_RE.exec(ctx.path) : null;
    const im = ctx.method === 'PATCH' ? ITEM_RE.exec(ctx.path) : null;
    const dm = ctx.method === 'DELETE' ? ITEM_RE.exec(ctx.path) : null;
    if (!isCreate && !(up && ((up[2] === 'parts' && ctx.method === 'GET') || ((up[2] === 'complete' || up[2] === 'restart') && ctx.method === 'POST')))
      && !(tm && ctx.method === 'PATCH') && !sm && !im && !dm) return false;
    if (!videos || (tm && !sessions)) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
    const subject = ctx.getSubject();
    if (subject?.kind !== 'user') { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
    if (isCreate) { await create(req, res, ctx, subject); return true; }
    let id;
    try { id = decodeURIComponent((up || tm || sm || im || dm)[1]); } catch { err(res, 404, 'not_found', '動画が見つかりません'); return true; }
    const v = videos.get(id);
    if (!v || !isMemberOfOrg(subject, v.orgId)) { err(res, 404, 'not_found', '動画が見つかりません'); return true; }
    if (up) {
      if (v.uploaderUserId !== subject.userId) { err(res, 404, 'not_found', '動画が見つかりません'); return true; }
      await upload(req, res, up[2], v);
      return true;
    }
    if (sm) {
      // ブロックした人の動画は、無い動画と同じ 404(再生の API でも隠す)。
      if (blockedOf(ctx).has(v.uploaderUserId)) { err(res, 404, 'not_found', '動画が見つかりません'); return true; }
      if (sm[2] === 'stream') stream(res, v); else await media(req, res, v);
      return true;
    }
    if (dm) { remove(res, ctx, subject, v); return true; }
    if (im) { await patchOffset(req, res, v); return true; }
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
    if (!u) { err(res, 404, 'not_found', '動画が見つかりません'); return true; }
    send(res, 200, {
      video: {
        id: u.id, targetSessionId: u.targetSessionId, targetConfidence: u.targetConfidence,
        targetSource: u.targetSource, alsoInShot: u.alsoInShot,
      },
    });
    return true;
  };
}

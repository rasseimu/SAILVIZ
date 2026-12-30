// server/routes/photos.js
// 練習の写真 API(024)。動画(routes/videos.js)とは別で、レース・共有リンク・Drive への移し替えには入らない。すべて要ログイン・組織の部員だけ。
//   POST /api/photos { orgId, practiceDate, originalName, takenAt, width, height, sizeBytes, thumbBytes }
//     → { photo, upload: { url, thumbUrl } | null }(R2 へ PUT する署名付き URL。送り終えた写真の再登録は null)
//   POST /api/photos/:id/restart { width, height, sizeBytes, thumbBytes } → 登録と同じ形(書き出し直して送り直す。本人だけ。送り終えていれば 409 not_uploading)
//   POST /api/photos/:id/complete → { photo }(R2 に載った大きさが申告どおりなら ready。本人だけ。再送は成功扱い)
//   GET  /api/orgs/:orgId/practice/:date/photos → [photo](ready だけ。撮った時刻の順)
//   GET  /api/photos/:id → { photo }(URL の期限が切れたときの取り直し)
//   DELETE /api/photos/:id → { ok: true }(アップロードした本人、またはその組織の管理者)
// photo = { id, originalName, takenAt, width, height, sizeBytes, status, url, thumbUrl, expiresAt, canDelete, mine }。uploading の url は null。
// 組織の保存容量の上限(025)に収まらない登録・やり直し・確定は 409 storage_full。
// ブロック(017)した人の写真は、無い写真と同じ(一覧に出さず 404)。エラーは { error: { code, message } }。
import { randomUUID } from 'node:crypto';
import { send } from './http.js';
import { err, readJson } from './jsonApi.js';
import { isMemberOfOrg } from '../domain/policy.js';
import { canDeleteVideo } from '../domain/videoDelete.js';
import { blockedOf } from '../blocking.js';

const LIST_RE = /^\/api\/orgs\/([^/]+)\/practice\/([^/]+)\/photos$/;
const ITEM_RE = /^\/api\/photos\/([^/]+?)(\/complete|\/restart)?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const PHOTO_MAX_BYTES = 60 * 1024 * 1024;
export const THUMB_MAX_BYTES = 1024 * 1024;
const PUT_EXPIRES_S = 3600;
const JPEG = 'image/jpeg';

const intIn = (n, max) => Number.isInteger(n) && n > 0 && n <= max;
const sizesOk = (b) => intIn(b?.width, 100_000) && intIn(b?.height, 100_000) && intIn(b?.sizeBytes, PHOTO_MAX_BYTES) && intIn(b?.thumbBytes, THUMB_MAX_BYTES);
const sizesOf = (b) => ({ width: b.width, height: b.height, sizeBytes: b.sizeBytes, thumbBytes: b.thumbBytes });
const dec = (s) => { try { return decodeURIComponent(s); } catch { return null; } };

export function createPhotosRoute({ photos, r2, getExpiresS = 7200, now = Date.now, onDeleted = () => {}, quota = null }) {
  // 組織の保存容量(025。動画と写真の合計)に収まらなければ 409 を返して true。photoId は、やり直し・確定する写真(新しい写真は null)。
  const overQuota = (res, orgId, photoId, s) => {
    if (!quota || quota.fitsPhoto(orgId, photoId, s.sizeBytes + s.thumbBytes)) return false;
    quota.notify(orgId, { refused: true });
    err(res, 409, 'storage_full', '組織の保存容量が足りません。要らない動画や写真を消すか、組織の管理者に伝えてください');
    return true;
  };

  const photoJson = (ctx, subject, p) => {
    const ready = p.status === 'ready' && !!r2;
    return {
      id: p.id, originalName: p.originalName, takenAt: p.takenAt, width: p.width, height: p.height, sizeBytes: p.sizeBytes, status: p.status,
      url: ready ? r2.presignGet(p.r2Key, getExpiresS, JPEG) : null,
      thumbUrl: ready ? r2.presignGet(p.thumbKey, getExpiresS, JPEG) : null,
      expiresAt: ready ? now() + getExpiresS * 1000 : null,
      canDelete: canDeleteVideo(subject, p, { isOrgAdmin: !!ctx.accounts?.isOrgAdmin?.(p.orgId, subject.userId) }), // 動画と同じ規則
      mine: p.uploaderUserId === subject.userId,
    };
  };
  const uploadOf = (p) => ({ url: r2.presignPut(p.r2Key, PUT_EXPIRES_S), thumbUrl: r2.presignPut(p.thumbKey, PUT_EXPIRES_S) });

  async function create(req, res, ctx, subject) {
    let b;
    try { b = await readJson(req); } catch { err(res, 422, 'invalid_input', 'JSON を読めません'); return; }
    if (typeof b?.orgId !== 'string' || !isMemberOfOrg(subject, b.orgId)
      || (ctx.accounts?.isMember && !ctx.accounts.isMember(b.orgId, subject.userId))) { // 本文を待つ間に退会・脱退した
      err(res, 404, 'not_found', '組織が見つかりません'); return;
    }
    if (!r2) { err(res, 503, 'photo_storage_unavailable', '写真の保存先が設定されていません'); return; }
    if (typeof b.originalName !== 'string' || b.originalName.length < 1 || b.originalName.length > 255
      || typeof b.practiceDate !== 'string' || !DATE_RE.test(b.practiceDate) || !intIn(b.takenAt, Number.MAX_SAFE_INTEGER) || !sizesOk(b)) {
      err(res, 422, 'invalid_input', '写真の情報が正しくありません'); return;
    }
    const size = sizesOf(b);
    const dup = photos.findDup({ orgId: b.orgId, uploaderUserId: subject.userId, originalName: b.originalName, takenAt: b.takenAt });
    if (dup) {
      if (dup.status === 'uploading' && overQuota(res, b.orgId, dup.id, size)) return;
      const again = photos.restart(dup.id, { ...size, nowMs: now() });
      const p = photos.get(dup.id);
      send(res, 200, { photo: photoJson(ctx, subject, p), upload: again ? uploadOf(p) : null });
      return;
    }
    if (overQuota(res, b.orgId, null, size)) return; // ここから行を作るまで await しない
    const id = randomUUID();
    const base = `photos/${b.orgId}/${b.practiceDate}/${id}`;
    const p = photos.create({
      id, orgId: b.orgId, practiceDate: b.practiceDate, uploaderUserId: subject.userId, originalName: b.originalName, takenAt: b.takenAt,
      ...size, r2Key: `${base}.jpg`, thumbKey: `${base}_s.jpg`, createdAt: now(),
    });
    send(res, 200, { photo: photoJson(ctx, subject, p), upload: uploadOf(p) });
  }

  async function restart(req, res, ctx, subject, id) {
    let b;
    try { b = await readJson(req); } catch { err(res, 422, 'invalid_input', 'JSON を読めません'); return; }
    if (!r2) { err(res, 503, 'photo_storage_unavailable', '写真の保存先が設定されていません'); return; }
    if (!sizesOk(b)) { err(res, 422, 'invalid_input', '写真の情報が正しくありません'); return; }
    const cur = photos.get(id);
    if (cur?.status === 'uploading' && overQuota(res, cur.orgId, id, b)) return;
    const again = photos.restart(id, { ...sizesOf(b), nowMs: now() });
    const p = photos.get(id);
    if (!p) { err(res, 404, 'not_found', '写真が見つかりません'); return; } // 本文を待つ間に消された
    if (!again) { err(res, 409, 'not_uploading', '送り終わっています'); return; }
    send(res, 200, { photo: photoJson(ctx, subject, p), upload: uploadOf(p) });
  }

  async function complete(res, ctx, subject, p) {
    if (p.status !== 'ready') {
      if (!r2) { err(res, 503, 'photo_storage_unavailable', '写真の保存先が設定されていません'); return; }
      const [full, thumb] = await Promise.all([r2.head(p.r2Key), r2.head(p.thumbKey)]);
      // 署名付き URL は長さを縛れないので、載った大きさが申告どおりかを確かめる。
      if (full?.size !== p.sizeBytes || thumb?.size !== p.thumbBytes) { err(res, 409, 'upload_incomplete', '送り終わっていません'); return; }
      if (overQuota(res, p.orgId, p.id, p)) return; // 1 日たった送りかけは数えていないので、確定の前に見直す
      if (photos.markReady(p.id)) quota?.notify(p.orgId);
    }
    const done = photos.get(p.id);
    if (!done) { err(res, 404, 'not_found', '写真が見つかりません'); return; } // 確かめている間に消された
    send(res, 200, { photo: photoJson(ctx, subject, done) });
  }

  return async function photosRoute(req, res, ctx) {
    const { path, method } = ctx;
    const isCreate = path === '/api/photos' && method === 'POST';
    const lm = method === 'GET' ? LIST_RE.exec(path) : null;
    const im = ITEM_RE.exec(path);
    if (!isCreate && !lm && !(im && (im[2] ? method === 'POST' : method === 'GET' || method === 'DELETE'))) return false;
    if (!photos) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
    const subject = ctx.getSubject();
    if (subject?.kind !== 'user') { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
    if (isCreate) { await create(req, res, ctx, subject); return true; }
    if (lm) {
      const orgId = dec(lm[1]); const date = dec(lm[2]);
      if (orgId == null || !isMemberOfOrg(subject, orgId)) { err(res, 404, 'not_found', '組織が見つかりません'); return true; }
      if (date == null || !DATE_RE.test(date)) { err(res, 422, 'invalid_input', 'date は YYYY-MM-DD です'); return true; }
      const blocked = blockedOf(ctx);
      send(res, 200, photos.listByDay(orgId, date).filter((p) => !blocked.has(p.uploaderUserId)).map((p) => photoJson(ctx, subject, p)));
      return true;
    }
    const id = dec(im[1]);
    const p = id == null ? null : photos.get(id);
    const mine = p?.uploaderUserId === subject.userId;
    // 組織の外の人・ブロックした人の写真・ほかの人の送りかけは、無い写真と同じ。
    if (!p || !isMemberOfOrg(subject, p.orgId) || (!mine && (p.status !== 'ready' || im[2] || blockedOf(ctx).has(p.uploaderUserId)))) {
      err(res, 404, 'not_found', '写真が見つかりません'); return true;
    }
    if (im[2] === '/restart') { await restart(req, res, ctx, subject, p.id); return true; }
    if (im[2]) { await complete(res, ctx, subject, p); return true; }
    if (method === 'GET') { send(res, 200, { photo: photoJson(ctx, subject, p) }); return true; }
    if (!canDeleteVideo(subject, p, { isOrgAdmin: !!ctx.accounts?.isOrgAdmin?.(p.orgId, subject.userId) })) {
      err(res, 403, 'forbidden', 'この写真を削除する権限がありません'); return true;
    }
    photos.deleteWithPurge(p.id, now());
    send(res, 200, { ok: true });
    quota?.notify(p.orgId);
    onDeleted();
    return true;
  };
}

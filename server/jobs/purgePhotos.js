// server/jobs/purgePhotos.js
// 削除した写真の実体(R2)を消す。両方消せたときだけ削除待ちの行を消し、失敗は次の回(次の削除・夜間ジョブ)が拾い直す。
// 送りかけのまま 1 日たった写真も、ここで削除待ちに入れて片付ける。ログには id と例外名だけ。
export const UPLOAD_STALE_MS = 24 * 3600_000;

export async function runPhotoPurge({ photos, r2, now, timeoutMs = 30_000, budgetMs = 60_000, log = console.error }) {
  const out = { purged: 0, failed: 0 };
  if (!photos || !r2) return out;
  photos.expireUploads(now(), UPLOAD_STALE_MS);
  const t0 = Date.now();
  for (const row of photos.listPurges()) {
    if (Date.now() - t0 >= budgetMs) break;
    try {
      for (const key of [row.r2Key, row.thumbKey]) await r2.del(key, { signal: AbortSignal.timeout(timeoutMs) });
      photos.removePurge(row.photoId);
      out.purged += 1;
    } catch (e) {
      out.failed += 1;
      log(`[photo-purge] ${row.photoId} failed: ${e?.name ?? 'Error'}`);
    }
  }
  return out;
}

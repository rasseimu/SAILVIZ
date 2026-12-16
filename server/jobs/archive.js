// server/jobs/archive.js
// 練習動画の夜間アーカイブ(R2 → Drive)。ready のまま一定時間たった動画を Drive へ移し、
// Drive が同じサイズだと確認できてから R2 を消す。確認前の失敗は ready に戻す(R2 は消さない)。
export const CHUNK = 8 * 1024 * 1024;

// body(ReadableStream / 非同期反復可)を最大 CHUNK バイトずつ yield する。メモリは 1 塊ぶんだけ。
async function* chunksOf(body) {
  let buf = Buffer.allocUnsafe(CHUNK);
  let len = 0;
  for await (const piece of body) {
    let off = 0;
    while (off < piece.length) {
      const n = Math.min(CHUNK - len, piece.length - off);
      buf.set(piece.subarray(off, off + n), len);
      len += n; off += n;
      if (len === CHUNK) { yield buf; buf = Buffer.allocUnsafe(CHUNK); len = 0; }
    }
  }
  if (len > 0) yield buf.subarray(0, len);
}

async function transfer({ video, r2, drive, orgSlug }) {
  const total = video.sizeBytes;
  const parentId = await drive.ensureFolderPath(['SailViz', orgSlug(video.orgId), video.practiceDate]);
  const sessionUrl = await drive.startResumable({ name: `${video.id}.mp4`, parentId, size: total, mimeType: 'video/mp4' });
  const { body } = await r2.getStream(video.r2Key);
  let sent = 0; let fileId = null;
  for await (const chunk of chunksOf(body)) {
    if (sent + chunk.length > total) throw new Error('R2 stream longer than recorded size');
    const r = await drive.putChunk(sessionUrl, { start: sent, end: sent + chunk.length - 1, total, body: chunk });
    sent += chunk.length;
    if (r.done) fileId = r.fileId;
  }
  if (sent !== total) throw new Error(`R2 stream size ${sent} != recorded ${total}`);
  if (!fileId) throw new Error('Drive upload did not complete');
  const driveSize = await drive.getSize(fileId);
  if (driveSize !== total) throw new Error(`Drive size ${driveSize} != ${total}`);
  return fileId;
}

export async function runArchive({ videos, r2, drive, cfg, now, orgSlug }) {
  const out = { archived: [], failed: [], skipped: [], reclaimed: [], r2DeleteFailed: [] };
  for (const video of videos.listArchivable(now(), cfg.archiveAfterMs, cfg.archiveStaleMs)) {
    // 取り合い: 先に確保できた 1 つだけが進む。止まった archiving 行は確保時刻の compare-and-set で拾い直す。
    const stale = video.status === 'archiving';
    const claimed = stale
      ? videos.reclaimArchiving(video.id, video.archivingStartedAt, now())
      : videos.setStatus(video.id, 'ready', 'archiving', { archivingStartedAt: now() });
    if (!claimed) { out.skipped.push(video.id); continue; }
    if (stale) out.reclaimed.push(video.id);
    let fileId;
    try {
      fileId = await transfer({ video, r2, drive, orgSlug });
    } catch (e) {
      videos.setStatus(video.id, 'archiving', 'ready');
      out.failed.push({ id: video.id, reason: String(e && e.message || e) });
      continue;
    }
    videos.setStatus(video.id, 'archiving', 'archived', { storage: 'drive', driveFileId: fileId, archivedAt: now() });
    out.archived.push(video.id);
    try {
      await r2.del(video.r2Key);
      videos.setStatus(video.id, 'archived', 'archived', { r2DeletedAt: now() });
    } catch {
      out.r2DeleteFailed.push(video.id); // 行は archived のまま。R2 の 7 日ライフサイクルが後始末する。
    }
  }
  console.log(`[archive] archived=${out.archived.length} failed=${out.failed.length} reclaimed=${out.reclaimed.length} skipped=${out.skipped.length} r2DeleteFailed=${out.r2DeleteFailed.length}`);
  return out;
}

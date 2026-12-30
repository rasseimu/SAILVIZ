// server/jobs/archive.js
// 古い練習動画を R2 から消し、再生を Drive の写しに切り替える(夜間)。
// 対象は、サーバが部の Drive に写し終えて(jobs/driveBackup.js)、アップロードから cfg.archiveAfterMs たった動画だけ。
// 消す直前に、Drive の写しが同じ大きさで残っていることを確かめる。無い・違うなら R2 は消さず、写し直しに戻す。
// onProgress には 1 本ごとに { outcome } だけ渡す(公開ログに出してよい形。id・理由は含めない)。
export async function runArchive({ videos, r2, drive, cfg, now, onProgress = () => {} }) {
  const out = { archived: [], failed: [], skipped: [], reclaimed: [], r2DeleteFailed: [] };
  const report = (outcome) => { try { onProgress({ outcome }); } catch { /* 進捗の失敗で止めない */ } };
  for (const video of videos.listArchivable(now(), cfg.archiveAfterMs, cfg.archiveStaleMs)) {
    // 取り合い: 先に確保できた 1 つだけが進む。止まった archiving 行は確保時刻の compare-and-set で拾い直す。
    const stale = video.status === 'archiving';
    const token = now();
    const claimed = stale
      ? videos.reclaimArchiving(video.id, video.archivingStartedAt, token)
      : videos.setStatus(video.id, 'ready', 'archiving', { archivingStartedAt: token });
    if (!claimed) { out.skipped.push(video.id); report('skipped'); continue; }
    if (stale) out.reclaimed.push(video.id);
    let problem = null;
    let lost = false;
    try {
      const file = video.driveFileId ? await drive.getFile(video.driveFileId) : null;
      lost = !file || file.trashed || file.size !== video.sizeBytes;
      if (lost) problem = 'Drive copy is missing or has a different size; will copy again';
    } catch (e) { problem = String(e?.message ?? e); }
    if (problem) {
      if (videos.leaveArchiving(video.id, token, 'ready') && lost) videos.clearBackup(video.id);
      if (!videos.get(video.id)) { out.skipped.push(video.id); report('skipped'); continue; }
      out.failed.push({ id: video.id, reason: problem });
      report('failed');
      continue;
    }
    if (!videos.leaveArchiving(video.id, token, 'archived', { storage: 'drive', archivedAt: now() })) {
      out.skipped.push(video.id); report('skipped'); // 利用者が消した、または別の実行に取られた。R2 には触らない。
      continue;
    }
    out.archived.push(video.id);
    try {
      await r2.del(video.r2Key);
      videos.setStatus(video.id, 'archived', 'archived', { r2DeletedAt: now() });
      report('archived');
    } catch {
      out.r2DeleteFailed.push(video.id);
      report('r2DeleteFailed');
    }
  }
  console.log(`[archive] archived=${out.archived.length} failed=${out.failed.length} reclaimed=${out.reclaimed.length} skipped=${out.skipped.length} r2DeleteFailed=${out.r2DeleteFailed.length}`);
  return out;
}

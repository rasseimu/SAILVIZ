// server/jobs/purgeVideos.js
// 削除した動画の実体(R2・Drive)を消す。削除待ち(video_purges)の行は、必要な手順が全部成功したときだけ消す。
// 失敗・未設定の相手があれば行を残し、夜間ジョブ(/api/jobs/archive)が次に拾い直す。404 はどこでも成功扱い。

// 1 行を処理。'done'(行を消した)| 'wait'(アーカイブ中に消された行の確保切れ待ち)| 'keep'(未設定の相手がある)。失敗は例外。
export async function purgeOne(row, { videos, r2, drive, now, archiveStaleMs }) {
  let blocked = false;
  if (row.r2UploadId || row.r2Key) {
    if (!r2) blocked = true;
    else {
      if (row.r2UploadId && row.r2Key) await r2.abortMultipart(row.r2Key, row.r2UploadId);
      if (row.r2Key) await r2.del(row.r2Key);
    }
  }
  if (row.driveFileId) {
    if (!drive) blocked = true; else await drive.del(row.driveFileId);
  }
  if (blocked) return 'keep';
  if (row.wasArchiving) {
    // アーカイブの確保が切れるまでは、Drive への写しが後からできうる。切れてから名前で探して消す。
    if (now() < row.createdAt + archiveStaleMs) return 'wait';
    if (!drive) return 'keep';
    for (const id of await drive.findByName(`${row.videoId}.mp4`)) await drive.del(id);
  }
  videos.removePurge(row.videoId);
  return 'done';
}

// 削除待ちを全部処理。1 行の失敗で止めない。ログには id と例外名だけ。{ purged, failed } を返す。
export async function runPurge({ videos, r2, drive, now, archiveStaleMs, log = console.error }) {
  const out = { purged: 0, failed: 0 };
  for (const row of videos.listPurges()) {
    try {
      const r = await purgeOne(row, { videos, r2, drive, now, archiveStaleMs });
      if (r === 'done') out.purged += 1;
      else if (r === 'keep') out.failed += 1;
    } catch (e) {
      out.failed += 1;
      log(`[purge] ${row.videoId} failed: ${e?.name ?? 'Error'}`);
    }
  }
  return out;
}

// 1 本だけ(削除の直後)。例外は握りつぶしてログだけ。
export async function purgeById(id, deps) {
  const log = deps.log ?? console.error;
  try {
    const row = deps.videos.getPurge(id);
    if (row) await purgeOne(row, deps);
  } catch (e) { log(`[purge] ${id} failed: ${e?.name ?? 'Error'}`); }
}

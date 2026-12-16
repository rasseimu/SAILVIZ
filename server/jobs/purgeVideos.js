// server/jobs/purgeVideos.js
// 削除した動画の実体(R2・Drive)を消す。削除待ち(video_purges)の行は、必要な手順が全部成功したときだけ消す。
// 失敗・未設定の相手があれば行を残し、夜間ジョブ(/api/jobs/archive)が次に拾い直す。404 はどこでも成功扱い。
// 外への呼び出しはどれも timeoutMs で打ち切る(止まった接続で夜間ジョブを止めない)。
export const PURGE_TIMEOUT_MS = 30_000;
export const PURGE_BUDGET_MS = 180_000;

// 1 行を処理。'done'(行を消した)| 'wait'(アーカイブ中に消された行の確保切れ待ち)| 'keep'(未設定の相手がある)。失敗は例外。
export async function purgeOne(row, { videos, r2, drive, now, archiveStaleMs, timeoutMs = PURGE_TIMEOUT_MS }) {
  const o = () => ({ signal: AbortSignal.timeout(timeoutMs) });
  let blocked = false;
  if (row.r2UploadId || row.r2Key) {
    if (!r2) blocked = true;
    else {
      if (row.r2UploadId && row.r2Key) await r2.abortMultipart(row.r2Key, row.r2UploadId, o());
      if (row.r2Key) await r2.del(row.r2Key, o());
    }
  }
  if (row.driveFileId) {
    if (!drive) blocked = true; else await drive.del(row.driveFileId, o());
  }
  // 途中で失敗したアーカイブの写しが Drive に残りうる。Drive が使えるなら必ず名前(<id>.mp4)で探して全部消す。
  // Drive が使えないときは、アーカイブを 1 度も始めていない行だけを先へ進める。
  if (drive) for (const id of await drive.findByName(`${row.videoId}.mp4`, o())) await drive.del(id, o());
  else if (row.archiveAttempted || row.wasArchiving) blocked = true;
  if (blocked) return 'keep';
  // アーカイブ中に消された行は、確保が切れるまで Drive への写しが後からできうる。切れるまで行を残す。
  if (row.wasArchiving && now() < row.createdAt + archiveStaleMs) return 'wait';
  videos.removePurge(row.videoId);
  return 'done';
}

// 削除待ちを全部処理。1 行の失敗で止めない。予算(budgetMs)を超えたら残りは次回(失敗には数えない)。
// ログには id と例外名だけ。{ purged, failed } を返す。
export async function runPurge({ videos, r2, drive, now, archiveStaleMs, timeoutMs, budgetMs = PURGE_BUDGET_MS, log = console.error }) {
  const out = { purged: 0, failed: 0 };
  const t0 = Date.now();
  for (const row of videos.listPurges()) {
    if (Date.now() - t0 >= budgetMs) break;
    try {
      const r = await purgeOne(row, { videos, r2, drive, now, archiveStaleMs, timeoutMs });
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

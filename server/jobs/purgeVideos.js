// server/jobs/purgeVideos.js
// 削除した動画の実体(R2)を消す。削除待ち(video_purges)の行は、消し終えたときだけ消す。
// 部の Drive のファイルは、サーバが写したものも含めて消さない(サーバに Drive を消す処理は置かない)。
// 失敗・未設定の相手があれば行を残し、夜間ジョブ(/api/jobs/archive)が次に拾い直す。404 はどこでも成功扱い。
// 外への呼び出しはどれも timeoutMs で打ち切る(止まった接続で夜間ジョブを止めない)。
export const PURGE_TIMEOUT_MS = 30_000;
export const PURGE_BUDGET_MS = 180_000;

// 1 行を処理。'done'(行を消した)| 'keep'(R2 が未設定)。失敗は例外。
export async function purgeOne(row, { videos, r2, timeoutMs = PURGE_TIMEOUT_MS }) {
  const o = () => ({ signal: AbortSignal.timeout(timeoutMs) });
  if (row.r2UploadId || row.r2Key) {
    if (!r2) return 'keep';
    if (row.r2UploadId && row.r2Key) await r2.abortMultipart(row.r2Key, row.r2UploadId, o());
    if (row.r2Key) await r2.del(row.r2Key, o());
  }
  videos.removePurge(row.videoId);
  return 'done';
}

// 削除待ちを全部処理。1 行の失敗で止めない。予算(budgetMs)を超えたら残りは次回(失敗には数えない)。
// ログには id と例外名だけ。{ purged, failed } を返す。
export async function runPurge({ videos, r2, timeoutMs, budgetMs = PURGE_BUDGET_MS, log = console.error }) {
  const out = { purged: 0, failed: 0 };
  const t0 = Date.now();
  for (const row of videos.listPurges()) {
    if (Date.now() - t0 >= budgetMs) break;
    try {
      const r = await purgeOne(row, { videos, r2, timeoutMs });
      if (r === 'done') out.purged += 1; else out.failed += 1;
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

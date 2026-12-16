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
  try {
    for await (const chunk of chunksOf(body)) {
      if (sent + chunk.length > total) throw new Error('R2 stream longer than recorded size');
      const r = await drive.putChunk(sessionUrl, { start: sent, end: sent + chunk.length - 1, total, body: chunk });
      sent += chunk.length;
      if (r.done) fileId = r.fileId;
    }
  } catch (e) {
    // 途中で止めたら R2 の本文を閉じる(接続を残さない)。cancel の失敗は無視。
    try { await body?.cancel?.(); } catch { /* 閉じ済み・ロック中 */ }
    throw e;
  }
  // 以降の失敗には、できあがった Drive のファイル ID を載せる(消された動画の写しを呼び出し側が消せるように)。
  const withFile = (e) => Object.assign(e instanceof Error ? e : new Error(String(e)), { driveFileId: fileId });
  if (sent !== total) throw withFile(new Error(`R2 stream size ${sent} != recorded ${total}`));
  if (!fileId) throw new Error('Drive upload did not complete');
  try {
    const driveSize = await drive.getSize(fileId);
    if (driveSize !== total) throw new Error(`Drive size ${driveSize} != ${total}`);
  } catch (e) { throw withFile(e); }
  return fileId;
}

// onProgress には 1 本ごとに { outcome } だけ渡す(公開ログに出してよい形。id・理由は含めない)。
export async function runArchive({ videos, r2, drive, cfg, now, orgSlug, onProgress = () => {} }) {
  const out = { archived: [], failed: [], skipped: [], reclaimed: [], r2DeleteFailed: [] };
  const report = (outcome) => { try { onProgress({ outcome }); } catch { /* 進捗の失敗で止めない */ } };
  for (const video of videos.listArchivable(now(), cfg.archiveAfterMs, cfg.archiveStaleMs)) {
    // 取り合い: 先に確保できた 1 つだけが進む。止まった archiving 行は確保時刻の compare-and-set で拾い直す。
    // 確保時刻(token)はこの実行の印。archiving を出る遷移はすべて token 付きで、取られていたら何もしない。
    const stale = video.status === 'archiving';
    const token = now();
    const claimed = stale
      ? videos.reclaimArchiving(video.id, video.archivingStartedAt, token)
      : videos.setStatus(video.id, 'ready', 'archiving', { archivingStartedAt: token, archiveAttempted: 1 });
    if (!claimed) { out.skipped.push(video.id); report('skipped'); continue; }
    if (stale) out.reclaimed.push(video.id);
    // 転送中に利用者が動画を消した(行が無い)なら、できた Drive の写しを消して skipped に数える。消せなければ削除待ちの行が拾う。
    const goneByUser = async (fileId) => {
      if (videos.get(video.id)) return false;
      if (fileId) { try { await drive.del(fileId); } catch { /* 削除待ちの行(was_archiving)が名前で探して消す */ } }
      out.skipped.push(video.id); report('skipped');
      return true;
    };
    let fileId;
    try {
      fileId = await transfer({ video, r2, drive, orgSlug });
    } catch (e) {
      videos.leaveArchiving(video.id, token, 'ready'); // 取られていたら戻さない(相手の確保を壊さない)
      if (await goneByUser(e?.driveFileId)) continue;
      // できてしまった Drive の写しは残さない(消せなければ、後の削除・後始末が名前で探して消す)。
      if (e?.driveFileId) { try { await drive.del(e.driveFileId); } catch { /* 名前で探して消す経路がある */ } }
      out.failed.push({ id: video.id, reason: String(e && e.message || e) });
      report('failed');
      continue;
    }
    if (!videos.leaveArchiving(video.id, token, 'archived', { storage: 'drive', driveFileId: fileId, archivedAt: now() })) {
      if (await goneByUser(fileId)) continue;
      // 別の実行に確保を取られた。行は相手のもの。R2 は消さない(Drive 確認済みの行がない)。Drive の写しは孤児。
      console.warn(`[archive] claim lost for ${video.id}; orphan Drive file ${fileId} (R2 kept)`);
      out.failed.push({ id: video.id, reason: `claim lost after upload; orphan Drive file ${fileId}` });
      report('failed');
      continue;
    }
    out.archived.push(video.id);
    try {
      await r2.del(video.r2Key);
      videos.setStatus(video.id, 'archived', 'archived', { r2DeletedAt: now() });
      report('archived');
    } catch {
      out.r2DeleteFailed.push(video.id); // 行は archived のまま。R2 の 7 日ライフサイクルが後始末する。
      report('r2DeleteFailed');
    }
  }
  console.log(`[archive] archived=${out.archived.length} failed=${out.failed.length} reclaimed=${out.reclaimed.length} skipped=${out.skipped.length} r2DeleteFailed=${out.r2DeleteFailed.length}`);
  return out;
}

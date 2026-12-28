// server/jobs/driveBackup.js
// 練習動画の自動バックアップ(R2 → 部の Drive の共有フォルダ)。アップロードが終わるたびに走る。
// フォルダに同じ動画が無いときだけ写す。R2 は消さない(消すのは jobs/archive.js。しばらくたってから)。
// 部員のファイルは読むだけで、変えたり消したりしない。
import { backupFileName, backupFolderNames, findInFolder, isDayFolder } from '../domain/driveBackup.js';

export const CHUNK = 8 * 1024 * 1024;
const FOLDER = 'application/vnd.google-apps.folder';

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

// R2 の動画を Drive の parentId へ写し、大きさを確かめてファイル ID を返す。
// できあがった後の失敗には driveFileId を載せる(呼び出し側が写しを消せるように)。
async function copyToDrive({ video, r2, drive, parentId }) {
  const total = video.sizeBytes;
  const sessionUrl = await drive.startResumable({
    name: backupFileName(video.originalName), parentId, size: total, mimeType: 'video/mp4', videoId: video.id, durationMs: Math.round(video.durationS * 1000),
  });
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
  if (!fileId) throw new Error(`Drive upload did not complete (${sent}/${total})`);
  try {
    const size = await drive.getSize(fileId);
    if (size !== total) throw new Error(`Drive size ${size} != ${total}`);
  } catch (e) { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { driveFileId: fileId }); }
  return fileId;
}

// その日のフォルダ(複数ありうる)と、その中・1 つ下のフォルダのファイル。
async function lookUpDay({ drive, rootFolderId, practiceDate }) {
  const names = backupFolderNames(practiceDate);
  const yearId = await drive.ensureFolder(names.year, rootFolderId);
  const days = (await drive.listChildren(yearId)).filter((f) => f.mimeType === FOLDER && isDayFolder(f.name, practiceDate));
  const files = [];
  for (const day of days) {
    for (const f of await drive.listChildren(day.id)) {
      if (f.mimeType === FOLDER) files.push(...(await drive.listChildren(f.id)).filter((x) => x.mimeType !== FOLDER));
      else files.push(f);
    }
  }
  const target = days.find((d) => d.name === names.day) ?? days[0] ?? null;
  return { files, folderId: () => (target ? target.id : drive.ensureFolder(names.day, yearId)) };
}

// まだの動画を全部処理する。走っている間に増えた分も拾う。1 本の失敗で止めない。
// target は { orgId, folderId }(その組織の動画だけを、その共有フォルダへ)。
// onProgress には { outcome } だけ渡す(公開ログに出してよい形)。
export async function runDriveBackup({ videos, r2, drive, target, staleMs, now, onProgress = () => {} }) {
  const out = { copied: [], present: [], deferred: [], skipped: [], failed: [] };
  const done = (list, entry) => { out[list].push(entry); try { onProgress({ outcome: list }); } catch { /* 進捗の失敗で止めない */ } };
  const tried = new Set();
  for (;;) {
    const video = videos.listBackupPending(target.orgId, now() - staleMs).find((v) => !tried.has(v.id));
    if (!video) return out;
    tried.add(video.id);
    const token = now();
    if (!videos.claimBackup(video.id, token, token - staleMs)) { done('skipped', video.id); continue; }
    try {
      const day = await lookUpDay({ drive, rootFolderId: target.folderId, practiceDate: video.practiceDate });
      const found = findInFolder(day.files, video, now());
      if (found.kind === 'unknown') { videos.releaseBackup(video.id, token); done('deferred', video.id); continue; }
      const fileId = found.kind === 'missing' ? await copyToDrive({ video, r2, drive, parentId: await day.folderId() }) : found.fileId ?? null;
      const state = found.kind === 'present' ? 'present' : 'copied';
      if (videos.finishBackup(video.id, token, { state, driveFileId: fileId, at: now() })) { done(state, video.id); continue; }
      // 写している間に利用者が動画を消した、または確保を取られた。いま作った写しは残さない
      // (消せなくても、削除待ちの行が動画の印で探して消す)。
      if (found.kind === 'missing') await drive.del(fileId).catch(() => {});
      done('skipped', video.id);
    } catch (e) {
      if (e?.driveFileId) await drive.del(e.driveFileId).catch(() => {});
      const gone = !videos.get(video.id);
      videos.releaseBackup(video.id, token);
      if (gone) done('skipped', video.id);
      else done('failed', { id: video.id, reason: String(e?.message ?? e) });
    }
  }
}

const RETRY_MS = 15 * 60_000;
const RETRY_MAX_MS = 6 * 3600_000;

// 同時に 1 つだけ走らせる。走っている間に頼まれたら、終わったあとにもう 1 回。
// 失敗・保留が残ったら、間を空けてもう一度(だんだん長く)。
// wake は、この処理を HTTP のリクエストとして起こす関数(Fly はリクエストが無いとマシンを休止するため)。無い・失敗ならその場で走らせる。
export function createDriveBackupRunner({ run, wake = null, log = console.error, retryMs = RETRY_MS }) {
  let current = null; let again = false; let timer = null; let delay = retryMs;

  function start(onProgress) {
    if (current) { again = true; return current; }
    clearTimeout(timer);
    current = (async () => {
      let out;
      try {
        do { again = false; out = await run(onProgress); } while (again);
      } finally { current = null; }
      for (const f of out.failed) log(`[drive-backup] failed ${f.id}: ${f.reason}`);
      if (out.failed.length + out.deferred.length > 0) {
        timer = setTimeout(kick, delay); timer.unref?.();
        delay = Math.min(delay * 2, RETRY_MAX_MS);
      } else delay = retryMs;
      return out;
    })();
    return current;
  }

  // 応答を待たせずに走らせる。例外は出さない。
  function kick() {
    (async () => {
      if (wake) { try { await wake(); return; } catch (e) { log(`[drive-backup] wake failed: ${e?.name ?? 'Error'}`); } }
      await start();
    })().catch((e) => log(`[drive-backup] run aborted: ${e?.name ?? 'Error'}`));
  }
  return { start, kick, stop: () => clearTimeout(timer) };
}

// test/purge-videos.test.js — 削除待ちの後始末(S6.8)。R2/Drive は偽物、DB は :memory:。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const [major] = process.versions.node.split('.').map(Number);
const skip = major >= 24 ? undefined : 'node:sqlite(Node >=24)が要る';
const MIG_DIR = fileURLToPath(new URL('../server/db/migrations/', import.meta.url));
const HOUR = 3600_000;
const STALE = 2 * HOUR;

async function mk() {
  const { openDb } = await import('../server/db/connection.js');
  const { migrate, loadMigrations } = await import('../server/db/migrate.js');
  const { createVideosRepo } = await import('../server/repos/videosRepo.js');
  const { runPurge } = await import('../server/jobs/purgeVideos.js');
  const db = openDb(':memory:');
  migrate(db, loadMigrations(MIG_DIR), 1);
  return { videos: createVideosRepo({ db }), runPurge };
}
const add = (videos, over = {}) => videos.create({
  id: 'v1', orgId: 'o_a', practiceDate: '2026-10-26', uploaderUserId: 'u1', originalName: 'a.mov', recordedAt: 1000,
  durationS: 10, sizeBytes: 100, storage: 'r2', r2Key: 'videos/o_a/2026-10-26/v1.mp4', status: 'ready', createdAt: 0, ...over,
});
const fakes = () => {
  const r2 = { calls: [], fail: false };
  r2.abortMultipart = async (k, u) => { if (r2.fail) throw new Error('x'); r2.calls.push(`abort ${u}`); };
  r2.del = async (k) => { if (r2.fail) throw new Error('x'); r2.calls.push(`del ${k}`); };
  const drive = { calls: [], found: [] };
  drive.del = async (id) => { drive.calls.push(`del ${id}`); };
  drive.findByName = async (n) => { drive.calls.push(`find ${n}`); return drive.found; };
  return { r2, drive };
};
const quiet = () => {};

test('uploading: abort + delete key, row cleared', { skip }, async () => {
  const { videos, runPurge } = await mk(); const { r2, drive } = fakes();
  add(videos, { status: 'uploading', r2UploadId: 'UP' });
  videos.deleteWithPurge('v1', 5);
  const out = await runPurge({ videos, r2, drive, now: () => 10, archiveStaleMs: STALE, log: quiet });
  assert.deepEqual(out, { purged: 1, failed: 0 });
  assert.deepEqual(r2.calls, ['abort UP', 'del videos/o_a/2026-10-26/v1.mp4']);
  assert.equal(videos.getPurge('v1'), null);
});

test('a failing row does not stop the others; failed one is kept', { skip }, async () => {
  const { videos, runPurge } = await mk(); const { r2, drive } = fakes();
  add(videos); add(videos, { id: 'v2', originalName: 'b', r2Key: null, status: 'archived', storage: 'drive', driveFileId: 'D2' });
  videos.deleteWithPurge('v1', 1); videos.deleteWithPurge('v2', 2);
  r2.fail = true;
  const out = await runPurge({ videos, r2, drive, now: () => 10, archiveStaleMs: STALE, log: quiet });
  assert.deepEqual(out, { purged: 1, failed: 1 });
  assert.ok(videos.getPurge('v1')); assert.equal(videos.getPurge('v2'), null);
});

test('null client for needed storage keeps the row and counts failed', { skip }, async () => {
  const { videos, runPurge } = await mk(); const { drive } = fakes();
  add(videos);
  videos.deleteWithPurge('v1', 1);
  const out = await runPurge({ videos, r2: null, drive, now: () => 10, archiveStaleMs: STALE, log: quiet });
  assert.deepEqual(out, { purged: 0, failed: 1 });
  assert.ok(videos.getPurge('v1'));
});

test('was_archiving: R2 deleted now, row kept until the stale window passes, then Drive copies by name are deleted', { skip }, async () => {
  const { videos, runPurge } = await mk(); const { r2, drive } = fakes();
  add(videos, { status: 'archiving' });
  videos.deleteWithPurge('v1', 1000);
  assert.equal(videos.getPurge('v1').wasArchiving, true);
  let out = await runPurge({ videos, r2, drive, now: () => 1000 + STALE - 1, archiveStaleMs: STALE, log: quiet });
  assert.deepEqual(out, { purged: 0, failed: 0 });
  assert.deepEqual(r2.calls, ['del videos/o_a/2026-10-26/v1.mp4']);
  assert.deepEqual(drive.calls, ['find v1.mp4'], 'looks up copies already, but keeps the row until the window passes');
  assert.ok(videos.getPurge('v1'));
  drive.found = ['X1', 'X2'];
  out = await runPurge({ videos, r2, drive, now: () => 1000 + STALE, archiveStaleMs: STALE, log: quiet });
  assert.deepEqual(out, { purged: 1, failed: 0 });
  assert.deepEqual(drive.calls.slice(1), ['find v1.mp4', 'del X1', 'del X2']);
  assert.equal(videos.getPurge('v1'), null);
});

const attempt = (videos, id = 'v1') => {
  assert.ok(videos.setStatus(id, 'ready', 'archiving', { archivingStartedAt: 5, archiveAttempted: 1 }));
  assert.ok(videos.leaveArchiving(id, 5, 'ready'));
};

test('I1: a ready video whose earlier archive attempt failed still gets its Drive copy found by name and deleted', { skip }, async () => {
  const { videos, runPurge } = await mk(); const { r2, drive } = fakes();
  add(videos); attempt(videos);
  videos.deleteWithPurge('v1', 1);
  assert.equal(videos.getPurge('v1').archiveAttempted, true);
  drive.found = ['LEFT'];
  const out = await runPurge({ videos, r2, drive, now: () => 10, archiveStaleMs: STALE, log: quiet });
  assert.deepEqual(out, { purged: 1, failed: 0 });
  assert.deepEqual(drive.calls, ['find v1.mp4', 'del LEFT']);
  assert.equal(videos.getPurge('v1'), null);
});

test('I1: attempted + Drive not configured keeps the row; never attempted + no Drive clears it', { skip }, async () => {
  const { videos, runPurge } = await mk(); const { r2 } = fakes();
  add(videos); attempt(videos);
  add(videos, { id: 'v2', originalName: 'b', recordedAt: 2000, r2Key: 'k2' });
  videos.deleteWithPurge('v1', 1); videos.deleteWithPurge('v2', 1);
  assert.equal(videos.getPurge('v2').archiveAttempted, false);
  const out = await runPurge({ videos, r2, drive: null, now: () => 10, archiveStaleMs: STALE, log: quiet });
  assert.deepEqual(out, { purged: 1, failed: 1 });
  assert.ok(videos.getPurge('v1')); assert.equal(videos.getPurge('v2'), null);
});

// 既存の行(印が無いまま失敗した試行がある)でも、Drive が使えるなら必ず名前で探す。
test('I1: a Drive copy from an attempt made before the flag existed is still found and deleted', { skip }, async () => {
  const { videos, runPurge } = await mk(); const { r2, drive } = fakes();
  add(videos); drive.found = ['D_old'];
  videos.deleteWithPurge('v1', 1);
  assert.equal(videos.getPurge('v1').archiveAttempted, false);
  const out = await runPurge({ videos, r2, drive, now: () => 10, archiveStaleMs: STALE, log: quiet });
  assert.deepEqual(out, { purged: 1, failed: 0 });
  assert.deepEqual(drive.calls, ['find v1.mp4', 'del D_old']);
});

// 本物のクライアントに、signal が切れるまで返らない fetch を渡す。signal が届いていなければ永久に止まる。
const hangFor = async (over, hangs) => {
  const { videos, runPurge } = await mk();
  const { createR2Client } = await import('../server/storage/r2Client.js');
  const { createDriveClient } = await import('../server/storage/driveClient.js');
  const seen = [];
  const fetch = (url, init = {}) => {
    const u = String(url); const call = `${init.method ?? 'GET'} ${u}`;
    if (!hangs(call)) {
      const body = u.includes('oauth2') || u.includes('token') ? { access_token: 'T', expires_in: 3600 } : { files: [{ id: 'D9' }] };
      return Promise.resolve(init.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json(body));
    }
    return new Promise((_, rej) => {
      seen.push(init.signal);
      init.signal?.addEventListener('abort', () => rej(init.signal.reason));
    });
  };
  const r2 = createR2Client({ accountId: 'A', accessKeyId: 'K', secretAccessKey: 'S', bucket: 'b', fetch });
  const drive = createDriveClient({ clientId: 'c', clientSecret: 's', refreshToken: 'r', fetch });
  add(videos, over); videos.deleteWithPurge('v1', 1);
  const logs = [];
  const hold = setTimeout(() => {}, 5000); // AbortSignal.timeout だけでは Node が終わってしまう
  try {
    const out = await runPurge({ videos, r2, drive, now: () => 10, archiveStaleMs: STALE, timeoutMs: 40, log: (m) => logs.push(m) });
    return { out, seen, logs, row: videos.getPurge('v1') };
  } finally { clearTimeout(hold); }
};
const isToken = (c) => /token/.test(c);
for (const [name, over, hangs] of [
  ['R2 abort', { status: 'uploading', r2UploadId: 'UP' }, (c) => c.includes('uploadId=')],
  ['R2 delete', {}, (c) => c.startsWith('DELETE') && c.includes('v1.mp4')],
  ['Drive token', {}, isToken],
  ['Drive find', {}, (c) => !isToken(c) && c.startsWith('GET') && c.includes('/files')],
  ['Drive delete', {}, (c) => c.startsWith('DELETE') && c.includes('/files/D9')],
]) {
  test(`I2: a hanging ${name} is aborted at the timeout and the row is kept`, { skip, timeout: 4000 }, async () => {
    const { out, seen, logs, row } = await hangFor(over, hangs);
    assert.equal(seen.length, 1, 'the hanging call was reached once');
    assert.equal(seen[0]?.aborted, true);
    assert.deepEqual(out, { purged: 0, failed: 1 });
    assert.deepEqual(logs, ['[purge] v1 failed: TimeoutError']);
    assert.ok(row);
  });
}

test('I2: budget exhausted leaves the remaining rows queued, not failed', { skip }, async () => {
  const { videos, runPurge } = await mk(); const { r2, drive } = fakes();
  add(videos); videos.deleteWithPurge('v1', 1);
  const out = await runPurge({ videos, r2, drive, now: () => 10, archiveStaleMs: STALE, budgetMs: 0, log: quiet });
  assert.deepEqual(out, { purged: 0, failed: 0 });
  assert.ok(videos.getPurge('v1'));
});

test('M6: a failing purge insert rolls the delete back', { skip }, async () => {
  const { videos } = await mk();
  add(videos);
  videos.addPurge({ videoId: 'v1', r2Key: 'x', nowMs: 1 });
  assert.throws(() => videos.deleteWithPurge('v1', 2));
  assert.ok(videos.get('v1'), 'video row still there');
});

// test/purge-videos.test.js — 削除待ちの後始末(S6.8)。R2 は偽物、DB は :memory:。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const [major] = process.versions.node.split('.').map(Number);
const skip = major >= 24 ? undefined : 'node:sqlite(Node >=24)が要る';
const MIG_DIR = fileURLToPath(new URL('../server/db/migrations/', import.meta.url));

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
  return { r2 };
};
const quiet = () => {};

test('uploading: abort + delete key, row cleared', { skip }, async () => {
  const { videos, runPurge } = await mk(); const { r2 } = fakes();
  add(videos, { status: 'uploading', r2UploadId: 'UP' });
  videos.deleteWithPurge('v1', 5);
  const out = await runPurge({ videos, r2, log: quiet });
  assert.deepEqual(out, { purged: 1, failed: 0 });
  assert.deepEqual(r2.calls, ['abort UP', 'del videos/o_a/2026-10-26/v1.mp4']);
  assert.equal(videos.getPurge('v1'), null);
});

test('a failing row does not stop the others; failed one is kept', { skip }, async () => {
  const { videos, runPurge } = await mk(); const { r2 } = fakes();
  add(videos); add(videos, { id: 'v2', originalName: 'b', r2Key: null, status: 'archived', storage: 'drive', driveFileId: 'D2' });
  videos.deleteWithPurge('v1', 1); videos.deleteWithPurge('v2', 2);
  r2.fail = true;
  const out = await runPurge({ videos, r2, log: quiet });
  assert.deepEqual(out, { purged: 1, failed: 1 });
  assert.ok(videos.getPurge('v1')); assert.equal(videos.getPurge('v2'), null);
});

test('null client for needed storage keeps the row and counts failed', { skip }, async () => {
  const { videos, runPurge } = await mk();
  add(videos);
  videos.deleteWithPurge('v1', 1);
  const out = await runPurge({ videos, r2: null, log: quiet });
  assert.deepEqual(out, { purged: 0, failed: 1 });
  assert.ok(videos.getPurge('v1'));
});

test('Drive に写しがあっても、R2 だけ消して待たずに片づける', { skip }, async () => {
  const { videos, runPurge } = await mk(); const { r2 } = fakes();
  add(videos, { status: 'archiving', driveFileId: 'D1' });
  videos.deleteWithPurge('v1', 1000);
  assert.deepEqual(await runPurge({ videos, r2, log: quiet }), { purged: 1, failed: 0 });
  assert.deepEqual(r2.calls, ['del videos/o_a/2026-10-26/v1.mp4']);
  assert.equal(videos.getPurge('v1'), null);
});

// 本物のクライアントに、signal が切れるまで返らない fetch を渡す。signal が届いていなければ永久に止まる。
const hangFor = async (over, hangs) => {
  const { videos, runPurge } = await mk();
  const { createR2Client } = await import('../server/storage/r2Client.js');
  const seen = [];
  const fetch = (url, init = {}) => {
    const u = String(url); const call = `${init.method ?? 'GET'} ${u}`;
    if (!hangs(call)) return Promise.resolve(new Response(null, { status: 204 }));
    return new Promise((_, rej) => {
      seen.push(init.signal);
      init.signal?.addEventListener('abort', () => rej(init.signal.reason));
    });
  };
  const r2 = createR2Client({ accountId: 'A', accessKeyId: 'K', secretAccessKey: 'S', bucket: 'b', fetch });
  add(videos, over); videos.deleteWithPurge('v1', 1);
  const logs = [];
  const hold = setTimeout(() => {}, 5000); // AbortSignal.timeout だけでは Node が終わってしまう
  try {
    const out = await runPurge({ videos, r2, timeoutMs: 40, log: (m) => logs.push(m) });
    return { out, seen, logs, row: videos.getPurge('v1') };
  } finally { clearTimeout(hold); }
};
for (const [name, over, hangs] of [
  ['R2 abort', { status: 'uploading', r2UploadId: 'UP' }, (c) => c.includes('uploadId=')],
  ['R2 delete', {}, (c) => c.startsWith('DELETE') && c.includes('v1.mp4')],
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
  const { videos, runPurge } = await mk(); const { r2 } = fakes();
  add(videos); videos.deleteWithPurge('v1', 1);
  const out = await runPurge({ videos, r2, budgetMs: 0, log: quiet });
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

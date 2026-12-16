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
  assert.deepEqual(drive.calls, []);
  assert.ok(videos.getPurge('v1'));
  drive.found = ['X1', 'X2'];
  out = await runPurge({ videos, r2, drive, now: () => 1000 + STALE, archiveStaleMs: STALE, log: quiet });
  assert.deepEqual(out, { purged: 1, failed: 0 });
  assert.deepEqual(drive.calls, ['find v1.mp4', 'del X1', 'del X2']);
  assert.equal(videos.getPurge('v1'), null);
});

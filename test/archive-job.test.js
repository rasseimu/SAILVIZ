// test/archive-job.test.js — R2 → Drive のアーカイブ(S6.5)。R2/Drive は偽物、DB は :memory:。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const [major] = process.versions.node.split('.').map(Number);
const skip = major >= 24 ? undefined : 'node:sqlite(Node >=24)が要る';
const MIG_DIR = fileURLToPath(new URL('../server/db/migrations/', import.meta.url));
const MiB = 1024 * 1024;
const HOUR = 3600_000;
const cfg = { archiveAfterMs: 3 * HOUR, archiveStaleMs: 2 * HOUR };
const NOW = 100 * HOUR;

async function mk() {
  const { openDb } = await import('../server/db/connection.js');
  const { migrate, loadMigrations } = await import('../server/db/migrate.js');
  const { createVideosRepo } = await import('../server/repos/videosRepo.js');
  const { runArchive } = await import('../server/jobs/archive.js');
  const db = openDb(':memory:');
  migrate(db, loadMigrations(MIG_DIR), 1);
  return { videos: createVideosRepo({ db }), runArchive };
}
const add = (videos, over = {}) => videos.create({
  id: 'v1', orgId: 'o_a', practiceDate: '2026-10-26', uploaderUserId: 'u1', originalName: 'a.mov', recordedAt: 1000,
  durationS: 10, sizeBytes: 100, storage: 'r2', r2Key: 'videos/o_a/2026-10-26/v1.mp4', status: 'ready', createdAt: NOW - 4 * HOUR, ...over,
});

// 偽 R2: 大きさ size の本文を、小さな塊に分けて流す。
function fakeR2({ size, delFails = false } = {}) {
  const deleted = [];
  return {
    deleted,
    async getStream() {
      const body = new ReadableStream({
        start(c) {
          let left = size;
          while (left > 0) { const n = Math.min(left, 3 * MiB + 1); c.enqueue(new Uint8Array(n)); left -= n; }
          c.close();
        },
      });
      return { body, size };
    },
    async del(key) { if (delFails) throw new Error('r2 down'); deleted.push(key); },
  };
}
function fakeDrive({ failAt = null, sizeOff = 0 } = {}) {
  const d = { starts: 0, chunks: [], folders: [], total: 0 };
  d.ensureFolderPath = async (names) => { d.folders.push(names); return 'folder1'; };
  d.startResumable = async (a) => { d.starts += 1; d.start = a; await new Promise((r) => setTimeout(r, 5)); return `https://up/${d.starts}`; };
  d.putChunk = async (_url, { start, end, total, body }) => {
    if (failAt === d.chunks.length) throw new Error('drive down');
    d.chunks.push(body.length);
    assert.equal(body.length, end - start + 1);
    d.total = total;
    return end + 1 === total ? { done: true, fileId: 'F1' } : { done: false };
  };
  d.getSize = async () => d.total + sizeOff;
  return d;
}
const orgSlug = (id) => id;

test('success: archived, R2 deleted, drive_file_id saved', { skip }, async () => {
  const { videos, runArchive } = await mk();
  add(videos);
  const r2 = fakeR2({ size: 100 }); const drive = fakeDrive();
  const out = await runArchive({ videos, r2, drive, cfg, now: () => NOW, orgSlug });
  assert.deepEqual(out, { archived: ['v1'], failed: [], skipped: [], reclaimed: [], r2DeleteFailed: [] });
  const v = videos.get('v1');
  assert.equal(v.status, 'archived'); assert.equal(v.storage, 'drive'); assert.equal(v.driveFileId, 'F1');
  assert.equal(v.archivedAt, NOW); assert.equal(v.r2DeletedAt, NOW);
  assert.deepEqual(r2.deleted, ['videos/o_a/2026-10-26/v1.mp4']);
  assert.deepEqual(drive.folders, [['SailViz', 'o_a', '2026-10-26']]);
  assert.equal(drive.start.size, 100); assert.equal(drive.start.parentId, 'folder1');
});

test('Drive putChunk throws -> status ready, R2 kept', { skip }, async () => {
  const { videos, runArchive } = await mk();
  add(videos);
  const r2 = fakeR2({ size: 100 });
  const out = await runArchive({ videos, r2, drive: fakeDrive({ failAt: 0 }), cfg, now: () => NOW, orgSlug });
  assert.deepEqual(out.archived, []);
  assert.equal(out.failed.length, 1); assert.equal(out.failed[0].id, 'v1');
  assert.equal(videos.get('v1').status, 'ready'); assert.equal(videos.get('v1').storage, 'r2');
  assert.deepEqual(r2.deleted, []);
});

test('size mismatch -> status ready, R2 kept', { skip }, async () => {
  const { videos, runArchive } = await mk();
  add(videos);
  const r2 = fakeR2({ size: 100 });
  const out = await runArchive({ videos, r2, drive: fakeDrive({ sizeOff: -1 }), cfg, now: () => NOW, orgSlug });
  assert.equal(out.failed.length, 1); assert.match(out.failed[0].reason, /size/);
  assert.equal(videos.get('v1').status, 'ready'); assert.equal(videos.get('v1').driveFileId, null);
  assert.deepEqual(r2.deleted, []);
});

test('video newer than 3 h skipped', { skip }, async () => {
  const { videos, runArchive } = await mk();
  add(videos, { createdAt: NOW - 2 * HOUR });
  const drive = fakeDrive();
  const out = await runArchive({ videos, r2: fakeR2({ size: 100 }), drive, cfg, now: () => NOW, orgSlug });
  assert.deepEqual(out, { archived: [], failed: [], skipped: [], reclaimed: [], r2DeleteFailed: [] });
  assert.equal(drive.starts, 0); assert.equal(videos.get('v1').status, 'ready');
});

test('two concurrent runs archive a video once', { skip }, async () => {
  const { videos, runArchive } = await mk();
  add(videos);
  const r2 = fakeR2({ size: 100 }); const drive = fakeDrive();
  const args = { videos, r2, drive, cfg, now: () => NOW, orgSlug };
  const [a, b] = await Promise.all([runArchive(args), runArchive(args)]);
  assert.equal(drive.starts, 1);
  assert.equal(a.archived.length + b.archived.length, 1);
  assert.equal(r2.deleted.length, 1);
});

test('chunks are 8 MiB except last', { skip }, async () => {
  const { videos, runArchive } = await mk();
  const size = 20 * MiB;
  add(videos, { sizeBytes: size });
  const drive = fakeDrive();
  const out = await runArchive({ videos, r2: fakeR2({ size }), drive, cfg, now: () => NOW, orgSlug });
  assert.deepEqual(out.archived, ['v1']);
  assert.deepEqual(drive.chunks, [8 * MiB, 8 * MiB, 4 * MiB]);
});

test('r2.del failure after archiving is reported, row stays archived', { skip }, async () => {
  const { videos, runArchive } = await mk();
  add(videos);
  const out = await runArchive({ videos, r2: fakeR2({ size: 100, delFails: true }), drive: fakeDrive(), cfg, now: () => NOW, orgSlug });
  assert.deepEqual(out.archived, ['v1']); assert.deepEqual(out.r2DeleteFailed, ['v1']);
  assert.equal(videos.get('v1').status, 'archived'); assert.equal(videos.get('v1').r2DeletedAt, null);
});

const stuck = (videos, ageMs) => {
  add(videos, { status: 'archiving' });
  videos.setStatus('v1', 'archiving', 'archiving', { archivingStartedAt: NOW - ageMs });
};

test('stale archiving row (3 h old) is reclaimed and archived', { skip }, async () => {
  const { videos, runArchive } = await mk();
  stuck(videos, 3 * HOUR);
  const r2 = fakeR2({ size: 100 }); const drive = fakeDrive();
  const out = await runArchive({ videos, r2, drive, cfg, now: () => NOW, orgSlug });
  assert.deepEqual(out.archived, ['v1']); assert.deepEqual(out.reclaimed, ['v1']);
  assert.equal(videos.get('v1').status, 'archived'); assert.equal(videos.get('v1').archivingStartedAt, null);
  assert.deepEqual(r2.deleted, ['videos/o_a/2026-10-26/v1.mp4']);
});

test('fresh archiving row (10 min old) is left alone', { skip }, async () => {
  const { videos, runArchive } = await mk();
  stuck(videos, 10 * 60_000);
  const drive = fakeDrive();
  const out = await runArchive({ videos, r2: fakeR2({ size: 100 }), drive, cfg, now: () => NOW, orgSlug });
  assert.deepEqual(out.archived, []); assert.deepEqual(out.reclaimed, []);
  assert.equal(drive.starts, 0); assert.equal(videos.get('v1').status, 'archiving');
});

test('two concurrent runs on one stale row upload it once', { skip }, async () => {
  const { videos, runArchive } = await mk();
  stuck(videos, 3 * HOUR);
  const drive = fakeDrive();
  const args = { videos, r2: fakeR2({ size: 100 }), drive, cfg, now: () => NOW, orgSlug };
  const [a, b] = await Promise.all([runArchive(args), runArchive(args)]);
  assert.equal(drive.starts, 1);
  assert.equal(a.archived.length + b.archived.length, 1);
});

test('failure on a reclaimed row returns it to ready', { skip }, async () => {
  const { videos, runArchive } = await mk();
  stuck(videos, 3 * HOUR);
  const out = await runArchive({ videos, r2: fakeR2({ size: 100 }), drive: fakeDrive({ failAt: 0 }), cfg, now: () => NOW, orgSlug });
  assert.equal(out.failed.length, 1);
  assert.equal(videos.get('v1').status, 'ready'); assert.equal(videos.get('v1').archivingStartedAt, null);
});

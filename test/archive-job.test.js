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

// 2 つの実行が入れ違う(A が止まり、B が拾い直す)。A の後始末は B の確保を壊さない。
const oneChunkR2 = () => {
  const r2 = { deleted: [], cancelled: 0 };
  r2.getStream = async () => ({ body: (async function* () { yield new Uint8Array(100); })() });
  r2.del = async (key) => { r2.deleted.push(key); };
  return r2;
};
const gatedDrive = (gate, { fail = false, fileId } = {}) => ({
  ensureFolderPath: async () => 'f', startResumable: async () => 's',
  putChunk: async () => { await gate; if (fail) throw new Error('socket dead'); return { done: true, fileId }; },
  getSize: async () => 100,
});
const tick = () => new Promise((r) => setTimeout(r, 10));

test('stale run A failing after B reclaimed does not revert B, B archives and deletes R2', { skip }, async () => {
  const { videos, runArchive } = await mk();
  add(videos);
  let t = NOW; const now = () => t;
  const r2 = oneChunkR2();
  let relA; const gA = new Promise((r) => { relA = r; });
  let relB; const gB = new Promise((r) => { relB = r; });
  const a = runArchive({ videos, r2, drive: gatedDrive(gA, { fail: true }), cfg, now, orgSlug });
  await tick();
  t += 24 * HOUR;
  const b = runArchive({ videos, r2, drive: gatedDrive(gB, { fileId: 'F_B' }), cfg, now, orgSlug });
  await tick();
  relA(); const outA = await a;
  assert.equal(outA.failed.length, 1);
  assert.equal(videos.get('v1').status, 'archiving', 'A must not revert B\'s claim');
  relB(); const outB = await b;
  assert.deepEqual(outB.archived, ['v1']);
  const v = videos.get('v1');
  assert.equal(v.status, 'archived'); assert.equal(v.driveFileId, 'F_B'); assert.equal(v.storage, 'drive');
  assert.deepEqual(r2.deleted, ['videos/o_a/2026-10-26/v1.mp4']);
});

test('stale run A finishing after B already archived skips r2.del and reports the orphan', { skip }, async () => {
  const { videos, runArchive } = await mk();
  add(videos);
  let t = NOW; const now = () => t;
  const r2 = oneChunkR2();
  let relA; const gA = new Promise((r) => { relA = r; });
  const a = runArchive({ videos, r2, drive: gatedDrive(gA, { fileId: 'F_A' }), cfg, now, orgSlug });
  await tick();
  t += 24 * HOUR;
  const outB = await runArchive({ videos, r2, drive: gatedDrive(Promise.resolve(), { fileId: 'F_B' }), cfg, now, orgSlug });
  assert.deepEqual(outB.archived, ['v1']);
  r2.deleted.length = 0;
  const warn = console.warn; const warned = []; console.warn = (...x) => warned.push(x.join(' '));
  let outA;
  try { relA(); outA = await a; } finally { console.warn = warn; }
  assert.deepEqual(outA.archived, []);
  assert.equal(outA.failed.length, 1); assert.match(outA.failed[0].reason, /claim lost/);
  assert.deepEqual(r2.deleted, [], 'A must not delete R2');
  assert.equal(videos.get('v1').driveFileId, 'F_B');
  assert.ok(warned.some((l) => l.includes('F_A')), 'orphan Drive fileId is logged');
});

test('R2 body is cancelled when the transfer throws', { skip }, async () => {
  const { videos, runArchive } = await mk();
  add(videos);
  // 反復の return では止まらない本文(fetch 以外の実装)でも、失敗時に cancel が呼ばれること。
  let cancelled = 0;
  const body = {
    async* [Symbol.asyncIterator]() { yield new Uint8Array(100); },
    cancel() { cancelled += 1; return Promise.resolve(); },
  };
  const r2 = { deleted: [], getStream: async () => ({ body }), del: async () => {} };
  const out = await runArchive({ videos, r2, drive: fakeDrive({ failAt: 0 }), cfg, now: () => NOW, orgSlug });
  assert.equal(out.failed.length, 1);
  assert.equal(cancelled, 1);
});

test('onProgress gets one event per video with outcome only', { skip }, async () => {
  const { videos, runArchive } = await mk();
  add(videos);
  add(videos, { id: 'v2', originalName: 'b.mov' });
  const events = [];
  let n = 0;
  const drive = fakeDrive();
  const failing = { ...drive, putChunk: async (...x) => { n += 1; if (n === 1) throw new Error('drive down'); return drive.putChunk(...x); } };
  await runArchive({ videos, r2: fakeR2({ size: 100 }), drive: failing, cfg, now: () => NOW, orgSlug, onProgress: (e) => events.push(e) });
  assert.deepEqual(events.map((e) => e.outcome), ['failed', 'archived']);
});

// ---- 転送中に利用者が動画を消した(S6.8) ----
const delDrive = (gate, { fileId = 'F_X', fail = false } = {}) => {
  const d = gatedDrive(gate, { fileId, fail });
  d.deleted = []; d.del = async (id) => { d.deleted.push(id); };
  return d;
};

test('deleted before the transfer completes: Drive copy deleted, counted skipped not failed', { skip }, async () => {
  const { videos, runArchive } = await mk();
  add(videos);
  let rel; const g = new Promise((r) => { rel = r; });
  const drive = delDrive(g);
  const run = runArchive({ videos, r2: oneChunkR2(), drive, cfg, now: () => NOW, orgSlug });
  await tick();
  videos.deleteWithPurge('v1', NOW);
  rel(); const out = await run;
  assert.deepEqual(out.skipped, ['v1']); assert.deepEqual(out.failed, []); assert.deepEqual(out.archived, []);
  assert.deepEqual(drive.deleted, ['F_X']);
});

test('deleted while the transfer fails: skipped, not failed (no Drive file to delete)', { skip }, async () => {
  const { videos, runArchive } = await mk();
  add(videos);
  let rel; const g = new Promise((r) => { rel = r; });
  const drive = delDrive(g, { fail: true });
  const run = runArchive({ videos, r2: oneChunkR2(), drive, cfg, now: () => NOW, orgSlug });
  await tick();
  videos.deleteWithPurge('v1', NOW);
  rel(); const out = await run;
  assert.deepEqual(out.skipped, ['v1']); assert.deepEqual(out.failed, []);
  assert.deepEqual(drive.deleted, []);
});

test('deleted after the transfer completes (archived): purge row carries the Drive file id', { skip }, async () => {
  const { videos, runArchive } = await mk();
  add(videos);
  const out = await runArchive({ videos, r2: oneChunkR2(), drive: delDrive(Promise.resolve()), cfg, now: () => NOW, orgSlug });
  assert.deepEqual(out.archived, ['v1']);
  videos.deleteWithPurge('v1', NOW);
  assert.equal(videos.getPurge('v1').driveFileId, 'F_X');
  assert.equal(videos.getPurge('v1').r2Key, null, 'R2 already deleted');
});

test('Drive delete fails for a deleted video: still skipped; the was_archiving purge row remains', { skip }, async () => {
  const { videos, runArchive } = await mk();
  add(videos);
  let rel; const g = new Promise((r) => { rel = r; });
  const drive = delDrive(g); drive.del = async () => { throw new Error('drive down'); };
  const run = runArchive({ videos, r2: oneChunkR2(), drive, cfg, now: () => NOW, orgSlug });
  await tick();
  videos.deleteWithPurge('v1', NOW);
  rel(); const out = await run;
  assert.deepEqual(out.skipped, ['v1']); assert.deepEqual(out.failed, []);
  assert.equal(videos.getPurge('v1').wasArchiving, true);
});

test('I1: a failure after the Drive file is known deletes it; if that delete fails, a later delete+purge still removes every copy', { skip }, async () => {
  const { videos, runArchive } = await mk();
  const { runPurge } = await import('../server/jobs/purgeVideos.js');
  add(videos);
  const files = new Map(); let nextId = 0; let delFails = true;
  const drive = (sizeOff) => ({
    ensureFolderPath: async () => 'f', startResumable: async () => 's',
    putChunk: async () => { const id = `F${++nextId}`; files.set(id, 'v1.mp4'); return { done: true, fileId: id }; },
    getSize: async () => 100 + sizeOff,
    del: async (id) => { if (delFails) throw new Error('down'); files.delete(id); },
    findByName: async (n) => [...files].filter(([, nm]) => nm === n).map(([id]) => id),
  });
  const d1 = drive(1);
  let out = await runArchive({ videos, r2: oneChunkR2(), drive: d1, cfg, now: () => NOW, orgSlug });
  assert.equal(out.failed.length, 1);
  assert.deepEqual([...files.keys()], ['F1'], 'copy survived because its delete failed');
  assert.equal(videos.get('v1').status, 'ready');
  const d2 = drive(0);
  out = await runArchive({ videos, r2: oneChunkR2(), drive: d2, cfg, now: () => NOW, orgSlug });
  assert.deepEqual(out.archived, ['v1']);
  videos.deleteWithPurge('v1', NOW);
  delFails = false;
  const r = await runPurge({ videos, r2: { del: async () => {}, abortMultipart: async () => {} }, drive: d2, now: () => NOW, archiveStaleMs: cfg.archiveStaleMs, log: () => {} });
  assert.deepEqual(r, { purged: 1, failed: 0 });
  assert.equal(files.size, 0, 'no Drive copy left');
  assert.equal(videos.getPurge('v1'), null);
});

test('I1: size mismatch after upload tries to delete the just-made Drive file', { skip }, async () => {
  const { videos, runArchive } = await mk();
  add(videos);
  const drive = fakeDrive({ sizeOff: -1 }); const deleted = [];
  drive.del = async (id) => { deleted.push(id); };
  const out = await runArchive({ videos, r2: fakeR2({ size: 100 }), drive, cfg, now: () => NOW, orgSlug });
  assert.equal(out.failed.length, 1);
  assert.deepEqual(deleted, ['F1']);
});

// test/archive-job.test.js — 古い動画を R2 から消し、再生を Drive の写しに切り替えるジョブ。R2/Drive は偽物、DB は :memory:。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skip, openVideos } from './helpers/videosDb.js';
import { runArchive } from '../server/jobs/archive.js';

const HOUR = 3600_000; const DAY = 24 * HOUR;
const cfg = { archiveAfterMs: 14 * DAY, archiveStaleMs: 2 * HOUR };
const NOW = 100 * DAY;
const KEY = 'videos/o_a/2026-10-26/v1.mp4';

function add(videos, { backup = 'copied', ...over } = {}) {
  const v = videos.create({
    id: 'v1', orgId: 'o_a', practiceDate: '2026-10-26', uploaderUserId: 'u1', originalName: 'a.mov', recordedAt: 1000,
    durationS: 10, sizeBytes: 100, storage: 'r2', r2Key: KEY, status: 'ready', createdAt: NOW - 15 * DAY, ...over,
  });
  if (backup) {
    assert.ok(videos.claimBackup(v.id, 1, 0));
    assert.ok(videos.finishBackup(v.id, 1, { state: backup, driveFileId: backup === 'copied' ? 'F1' : null, at: 1 }));
  }
}
const mk = async ({ file = { size: 100, trashed: false }, delFails = false } = {}) => {
  const { videos } = await openVideos();
  const r2 = { deleted: [], del: async (k) => { if (delFails) throw new Error('r2 down'); r2.deleted.push(k); } };
  const drive = { deleted: [], getFile: async () => { if (file instanceof Error) throw file; return file; }, del: async (id) => { drive.deleted.push(id); } };
  return { videos, r2, drive, run: () => runArchive({ videos, r2, drive, cfg, now: () => NOW }) };
};
const NONE = { archived: [], failed: [], skipped: [], reclaimed: [], r2DeleteFailed: [] };

test('写し終えて 2 週間たった動画: R2 を消し、Drive から再生する状態にする', { skip }, async () => {
  const t = await mk(); add(t.videos);
  assert.deepEqual(await t.run(), { ...NONE, archived: ['v1'] });
  const v = t.videos.get('v1');
  assert.deepEqual([v.status, v.storage, v.driveFileId, v.archivedAt, v.r2DeletedAt], ['archived', 'drive', 'F1', NOW, NOW]);
  assert.deepEqual(t.r2.deleted, [KEY]);
});

test('2 週間たっていない・まだ写していない・部員のファイルがある動画は、R2 に残す', { skip }, async () => {
  for (const over of [{ createdAt: NOW - 13 * DAY }, { backup: null }, { backup: 'present' }]) {
    const t = await mk(); add(t.videos, over);
    assert.deepEqual(await t.run(), NONE);
    assert.equal(t.videos.get('v1').status, 'ready');
    assert.deepEqual(t.r2.deleted, []);
  }
});

test('Drive の写しが無い・ゴミ箱・大きさ違い: R2 を消さず、写し直しに戻す', { skip }, async () => {
  for (const file of [null, { size: 100, trashed: true }, { size: 99, trashed: false }]) {
    const t = await mk({ file }); add(t.videos);
    const out = await t.run();
    assert.equal(out.failed.length, 1);
    const v = t.videos.get('v1');
    assert.deepEqual([v.status, v.driveBackup, v.driveFileId], ['ready', null, null]);
    assert.deepEqual(t.r2.deleted, []);
    assert.deepEqual(t.videos.listBackupPending('o_a', NOW).map((x) => x.id), ['v1']);
  }
});

test('Drive に聞けないだけなら、写しの記録も R2 もそのまま', { skip }, async () => {
  const t = await mk({ file: new Error('drive down') }); add(t.videos);
  assert.equal((await t.run()).failed.length, 1);
  const v = t.videos.get('v1');
  assert.deepEqual([v.status, v.driveBackup, v.driveFileId], ['ready', 'copied', 'F1']);
  assert.deepEqual(t.r2.deleted, []);
});

test('R2 の削除だけ失敗: 報告して、状態は archived のまま', { skip }, async () => {
  const t = await mk({ delFails: true }); add(t.videos);
  assert.deepEqual(await t.run(), { ...NONE, archived: ['v1'], r2DeleteFailed: ['v1'] });
  assert.equal(t.videos.get('v1').r2DeletedAt, null);
});

test('同時に 2 つ走っても 1 回だけ。止まった archiving は拾い直し、新しい archiving には触らない', { skip }, async () => {
  let t = await mk(); add(t.videos);
  const [a, b] = await Promise.all([t.run(), t.run()]);
  assert.equal(a.archived.length + b.archived.length, 1);
  assert.equal(t.r2.deleted.length, 1);
  for (const [age, archived] of [[3 * HOUR, ['v1']], [10 * 60_000, []]]) {
    t = await mk(); add(t.videos);
    t.videos.setStatus('v1', 'ready', 'archiving', { archivingStartedAt: NOW - age });
    const out = await t.run();
    assert.deepEqual(out.archived, archived); assert.deepEqual(out.reclaimed, archived);
  }
});

test('確かめている間に利用者が消した: skipped。R2 には触らない(削除待ちの行が消す)', { skip }, async () => {
  const t = await mk(); add(t.videos);
  t.drive.getFile = async () => { t.videos.deleteWithPurge('v1', NOW); return { size: 100, trashed: false }; };
  assert.deepEqual(await t.run(), { ...NONE, skipped: ['v1'] });
  assert.deepEqual(t.r2.deleted, []);
  assert.equal(t.videos.getPurge('v1').driveFileId, 'F1');
});

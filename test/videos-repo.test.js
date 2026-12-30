// test/videos-repo.test.js — videosRepo(010)。合成データのみ。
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
  const db = openDb(':memory:');
  migrate(db, loadMigrations(MIG_DIR), 1);
  return { db, repo: createVideosRepo({ db }) };
}
const base = (over = {}) => ({
  id: 'v1', orgId: 'o_a', practiceDate: '2026-10-26', uploaderUserId: 'u1', originalName: 'IMG_0001.MOV', recordedAt: 1000,
  durationS: 12.5, sizeBytes: 5000, storage: 'r2', r2Key: 'videos/o_a/2026-10-26/v1.mp4', r2UploadId: 'up1',
  status: 'uploading', createdAt: 10, ...over,
});

test('create は camelCase の行を返し、既定値が入る', { skip }, async () => {
  const { repo } = await mk();
  const v = repo.create(base());
  assert.equal(v.id, 'v1');
  assert.equal(v.offsetMs, 0);
  assert.equal(v.visibility, 'org');
  assert.equal(v.targetConfidence, 'none');
  assert.equal(v.targetSource, 'auto');
  assert.deepEqual(v.alsoInShot, []);
  assert.equal(repo.get('v1').originalName, 'IMG_0001.MOV');
  assert.equal(repo.get('nope'), null);
});

test('findDup は同じ 4 つ組で作った行を返す', { skip }, async () => {
  const { repo } = await mk();
  repo.create(base());
  const key = { orgId: 'o_a', uploaderUserId: 'u1', originalName: 'IMG_0001.MOV', recordedAt: 1000 };
  assert.equal(repo.findDup(key).id, 'v1');
  assert.equal(repo.findDup({ ...key, recordedAt: 1001 }), null);
  assert.equal(repo.findDup({ ...key, uploaderUserId: 'u2' }), null);
});

test("setStatus('v1','ready','archiving') は 1 回目だけ true", { skip }, async () => {
  const { repo } = await mk();
  repo.create(base({ status: 'ready' }));
  assert.equal(repo.setStatus('v1', 'ready', 'archiving'), true);
  assert.equal(repo.setStatus('v1', 'ready', 'archiving'), false);
  assert.equal(repo.get('v1').status, 'archiving');
  assert.equal(repo.setStatus('v1', 'archiving', 'archived', { driveFileId: 'd1', archivedAt: 99, r2DeletedAt: 100 }), true);
  const v = repo.get('v1');
  assert.equal(v.driveFileId, 'd1');
  assert.equal(v.archivedAt, 99);
  assert.equal(v.r2DeletedAt, 100);
});

test('listByDay は recorded_at 昇順、日と組織で絞る', { skip }, async () => {
  const { repo } = await mk();
  repo.create(base({ id: 'b', originalName: 'b', recordedAt: 3000 }));
  repo.create(base({ id: 'a', originalName: 'a', recordedAt: 1000 }));
  repo.create(base({ id: 'c', originalName: 'c', recordedAt: 2000 }));
  repo.create(base({ id: 'x', originalName: 'x', practiceDate: '2026-10-27' }));
  repo.create(base({ id: 'y', originalName: 'y', orgId: 'o_b' }));
  assert.deepEqual(repo.listByDay('o_a', '2026-10-26').map((v) => v.id), ['a', 'c', 'b']);
});

test('setTarget は alsoInShot を JSON で保存し配列で返す。setOffset も', { skip }, async () => {
  const { repo, db } = await mk();
  repo.create(base());
  const v = repo.setTarget('v1', { targetSessionId: 's1', confidence: 'high', alsoInShot: ['s2', 's3'], source: 'manual', filmedFromSessionId: 'sf' });
  assert.deepEqual(v.alsoInShot, ['s2', 's3']);
  assert.equal(v.targetSessionId, 's1');
  assert.equal(v.targetConfidence, 'high');
  assert.equal(v.targetSource, 'manual');
  assert.equal(v.filmedFromSessionId, 'sf');
  assert.equal(db.prepare("SELECT also_in_shot a FROM videos WHERE id = 'v1'").get().a, '["s2","s3"]');
  assert.equal(repo.setOffset('v1', -1500).offsetMs, -1500);
});

test('listArchivable は ready で、作成から ageMs 以上たったものだけ', { skip }, async () => {
  const { repo } = await mk();
  repo.create(base({ id: 'old', originalName: 'o', status: 'ready', createdAt: 100 }));
  repo.create(base({ id: 'new', originalName: 'n', status: 'ready', createdAt: 900 }));
  repo.create(base({ id: 'up', originalName: 'u', status: 'uploading', createdAt: 100 }));
  repo.create(base({ id: 'arc', originalName: 'a', status: 'archived', createdAt: 100 }));
  assert.deepEqual(repo.listArchivable(1000, 500), [], 'Drive に写し終えるまで対象にしない');
  for (const id of ['old', 'new']) { repo.claimBackup(id, 1, 0); repo.finishBackup(id, 1, { state: 'copied', driveFileId: `F-${id}`, at: 1 }); }
  assert.deepEqual(repo.listArchivable(1000, 500).map((v) => v.id), ['old']);
});

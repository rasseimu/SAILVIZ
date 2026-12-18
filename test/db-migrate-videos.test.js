// test/db-migrate-videos.test.js — 010: 練習動画の表(videos)と rec_sessions.role。
// node:sqlite が要る(Node >=22.5 / 24)。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const [major, minor] = process.versions.node.split('.').map(Number);
const hasSqlite = major > 22 || (major === 22 && minor >= 5);
const skipMsg = hasSqlite ? undefined : 'node:sqlite が要る(Node >=22.5 / 24)';
const MIG_DIR = fileURLToPath(new URL('../server/db/migrations/', import.meta.url));

let openDb, migrate, loadMigrations;
if (hasSqlite) {
  ({ openDb } = await import('../server/db/connection.js'));
  ({ migrate, loadMigrations } = await import('../server/db/migrate.js'));
}

const COLS = ['id', 'org_id', 'practice_date', 'uploader_user_id', 'original_name', 'recorded_at', 'duration_s', 'size_bytes',
  'offset_ms', 'storage', 'r2_key', 'r2_upload_id', 'drive_file_id', 'status', 'visibility', 'filmed_from_session_id',
  'target_session_id', 'target_confidence', 'target_source', 'also_in_shot', 'created_at', 'archived_at', 'r2_deleted_at'];
const row = (over = {}) => ({
  id: 'v1', org_id: 'o_a', practice_date: '2026-10-26', uploader_user_id: 'u1', original_name: 'IMG_0001.MOV', recorded_at: 1000,
  duration_s: 12.5, size_bytes: 1000, storage: 'r2', status: 'uploading', created_at: 1, ...over,
});
const ins = (db, r) => {
  const ks = Object.keys(r);
  db.prepare(`INSERT INTO videos (${ks.join(', ')}) VALUES (${ks.map(() => '?').join(', ')})`).run(...ks.map((k) => r[k]));
};

test('010 は videos を作り、既存の rec_sessions を role=sailing に埋める', { skip: skipMsg }, () => {
  const db = openDb(':memory:');
  const all = loadMigrations(MIG_DIR);
  assert.ok(all.find((m) => m.version === 10), '010 がある');
  migrate(db, all.filter((m) => m.version < 10), 1);
  db.prepare("INSERT INTO rec_sessions (id, owner_user_id, kind, boat_no, started_ms, status, visibility, created_at) VALUES ('s1', 'u1', 'practice', '1', 1, 'receiving', 'org', 1)").run();
  assert.equal(migrate(db, all.filter((m) => m.version <= 10), 2), 1);
  assert.equal(db.prepare("SELECT role FROM rec_sessions WHERE id = 's1'").get().role, 'sailing');
  assert.deepEqual(db.prepare('PRAGMA table_info(videos)').all().map((c) => c.name), COLS);
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='videos' AND name LIKE 'idx_%' ORDER BY name").all().map((r) => r.name);
  assert.equal(idx.length, 2);
  ins(db, row());
  assert.throws(() => ins(db, row({ id: 'v2' })), /UNIQUE/i, '同じ 4 つ組は入らない');
  assert.equal(migrate(db, all.filter((m) => m.version <= 10), 3), 0);
  db.close();
});

test('010 の CHECK: role と status', { skip: skipMsg }, () => {
  const db = openDb(':memory:');
  migrate(db, loadMigrations(MIG_DIR), 1);
  const sess = (id, role) => db.prepare(`INSERT INTO rec_sessions (id, owner_user_id, kind, boat_no, started_ms, status, visibility, created_at, role)
    VALUES (?, 'u1', 'practice', '1', 1, 'receiving', 'org', 1, ?)`).run(id, role);
  sess('a', 'safety');
  assert.throws(() => sess('b', 'motorboat'), /constraint|CHECK/i);
  ins(db, row({ id: 'ok1', status: 'archiving' }));
  assert.throws(() => ins(db, row({ id: 'bad', original_name: 'x', status: 'done' })), /constraint|CHECK/i);
  db.close();
});

test('011 は videos に archiving_started_at を足す', { skip: skipMsg }, () => {
  const db = openDb(':memory:');
  const all = loadMigrations(MIG_DIR);
  migrate(db, all.filter((m) => m.version <= 10), 1);
  assert.equal(migrate(db, all.filter((m) => m.version <= 11), 2), 1);
  assert.ok(db.prepare('PRAGMA table_info(videos)').all().some((c) => c.name === 'archiving_started_at'));
  db.close();
});

test('012 は video_purges を作る(video_id が主キー・created_at 必須)', { skip: skipMsg }, () => {
  const db = openDb(':memory:');
  migrate(db, loadMigrations(MIG_DIR), 1);
  assert.deepEqual(db.prepare('PRAGMA table_info(video_purges)').all().map((c) => c.name),
    ['video_id', 'r2_key', 'r2_upload_id', 'drive_file_id', 'was_archiving', 'archive_attempted', 'created_at']);
  db.prepare('INSERT INTO video_purges (video_id, created_at) VALUES (?, ?)').run('v1', 1);
  assert.throws(() => db.prepare('INSERT INTO video_purges (video_id, created_at) VALUES (?, ?)').run('v1', 2), /constraint|UNIQUE|PRIMARY/i);
  assert.throws(() => db.prepare('INSERT INTO video_purges (video_id) VALUES (?)').run('v2'), /constraint|NOT NULL/i);
  db.close();
});

test('012 は既存の動画のうち、アーカイブを試みた可能性があるものに印を付ける', { skip: skipMsg }, () => {
  const db = openDb(':memory:'); const all = loadMigrations(MIG_DIR);
  migrate(db, all.filter((m) => m.version < 12), 1);
  ['uploading', 'failed', 'ready', 'archiving', 'archived'].forEach((status, i) => ins(db, row({ id: status, status, recorded_at: i })));
  migrate(db, all, 2);
  const got = Object.fromEntries(db.prepare('SELECT id, archive_attempted a FROM videos').all().map((r) => [r.id, r.a]));
  assert.deepEqual(got, { uploading: 0, failed: 0, ready: 1, archiving: 1, archived: 1 });
});

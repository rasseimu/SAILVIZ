// test/migration-017.test.js — 017: ユーザーのブロックの表 user_blocks。列・型・制約・索引を固定する。
// node:sqlite が要る(Node >=22.5 / 24)。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const [major, minor] = process.versions.node.split('.').map(Number);
const hasSqlite = major > 22 || (major === 22 && minor >= 5);
const skip = hasSqlite ? undefined : 'node:sqlite が要る(Node >=22.5 / 24)';
const MIG_DIR = fileURLToPath(new URL('../server/db/migrations/', import.meta.url));

let openDb, migrate, loadMigrations;
if (hasSqlite) {
  ({ openDb } = await import('../server/db/connection.js'));
  ({ migrate, loadMigrations } = await import('../server/db/migrate.js'));
}

const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
const ins = (db, r) => db.prepare('INSERT INTO user_blocks (id, blocker_user_id, blocked_user_id, created_at) VALUES (?, ?, ?, ?)').run(r.id, r.blocker, r.blocked, r.at);

function upTo016() {
  const db = openDb(':memory:');
  const all = loadMigrations(MIG_DIR);
  assert.ok(all.find((m) => m.version === 17), '017 がある');
  migrate(db, all.filter((m) => m.version <= 16), 1);
  return { db, all };
}
const only17 = (all) => all.filter((m) => m.version <= 17); // 018 以降は別のテスト(migration-018.test.js)

test('017 は user_blocks だけを足す(列・型・NOT NULL・主キーは brief のとおり)', { skip }, () => {
  const { db, all } = upTo016();
  const before = tables(db);
  assert.equal(migrate(db, only17(all), 2), 1);
  assert.deepEqual(tables(db).filter((t) => !before.includes(t)), ['user_blocks']);
  assert.deepEqual(db.prepare('PRAGMA table_info(user_blocks)').all().map((c) => ({ name: c.name, type: c.type, notnull: c.notnull, pk: c.pk, dflt: c.dflt_value })), [
    { name: 'id', type: 'TEXT', notnull: 0, pk: 1, dflt: null },
    { name: 'blocker_user_id', type: 'TEXT', notnull: 1, pk: 0, dflt: null },
    { name: 'blocked_user_id', type: 'TEXT', notnull: 1, pk: 0, dflt: null },
    { name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0, dflt: null },
    { name: 'label', type: 'TEXT', notnull: 0, pk: 0, dflt: null }, // NULL = 相手のアカウント名を出す。入っていれば、その言葉を相手の名前の代わりに出す
  ]);
  assert.equal(db.prepare('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1').get().version, 17);
  db.close();
});

test('017: (blocker, blocked) は一意。同じ人を 2 度は入れられず、向きが逆・相手が違えば入る', { skip }, () => {
  const { db, all } = upTo016();
  migrate(db, only17(all), 2);
  const uniq = db.prepare('PRAGMA index_list(user_blocks)').all().filter((i) => i.unique && i.origin === 'u')
    .map((i) => db.prepare(`PRAGMA index_info(${i.name})`).all().map((c) => c.name).join(','));
  assert.deepEqual(uniq, ['blocker_user_id,blocked_user_id']);
  ins(db, { id: 'bl1', blocker: 'u1', blocked: 'u2', at: 1 });
  assert.throws(() => ins(db, { id: 'bl2', blocker: 'u1', blocked: 'u2', at: 2 }), /UNIQUE/);
  assert.throws(() => ins(db, { id: 'bl1', blocker: 'u1', blocked: 'u3', at: 2 }), /UNIQUE|PRIMARY/);
  ins(db, { id: 'bl3', blocker: 'u2', blocked: 'u1', at: 2 });
  ins(db, { id: 'bl4', blocker: 'u1', blocked: 'u3', at: 3 });
  assert.throws(() => db.prepare('INSERT INTO user_blocks (id, blocker_user_id, blocked_user_id) VALUES (?, ?, ?)').run('bl5', 'u1', 'u4'), /NOT NULL/);
  db.close();
});

test('017: 退会の消去が引く blocked_user_id には索引がある', { skip }, () => {
  const { db, all } = upTo016();
  migrate(db, only17(all), 2);
  const idx = db.prepare('PRAGMA index_list(user_blocks)').all().filter((i) => i.name.startsWith('idx_'))
    .map((i) => [i.name, db.prepare(`PRAGMA index_info(${i.name})`).all().map((c) => c.name).join(',')]);
  assert.deepEqual(idx, [['idx_user_blocks_blocked', 'blocked_user_id']]);
  db.close();
});

test('017 は 016 までのデータがある DB に当たり、既存の行を一つも変えない。再実行は何もしない', { skip }, () => {
  const { db, all } = upTo016();
  db.prepare('INSERT INTO users (id, email, name, created_at) VALUES (?, ?, ?, ?)').run('u1', 'a@example.test', 'テスト太郎', 1);
  db.prepare("INSERT INTO races (id, name, starts_at, visibility, created_by_user_id, created_at, updated_at) VALUES ('r1', 'テスト大会', 1, 'public', 'u1', 1, 1)").run();
  db.prepare("INSERT INTO comments (id, target_type, target_id, text, author_user_id, created_at, updated_at) VALUES ('c1', 'day', 'd', 't', 'u1', 1, 1)").run();
  const old = tables(db).filter((t) => t !== 'schema_migrations');
  const snap = () => Object.fromEntries(old.map((t) => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all().map((r) => ({ ...r }))]));
  const before = snap();
  assert.equal(migrate(db, only17(all), 2), 1);
  assert.deepEqual(snap(), before);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_blocks').get().n, 0);
  assert.equal(migrate(db, only17(all), 3), 0);
  assert.deepEqual(snap(), before);
  db.close();
});

test('017 が途中で失敗したら戻り、記録されない(直したものは当たる)', { skip }, () => {
  const { db, all } = upTo016();
  const m17 = all.find((m) => m.version === 17);
  const broken = { ...m17, sql: `${m17.sql}\nCREATE TABLE user_blocks (id TEXT);` };
  assert.throws(() => migrate(db, [...all.filter((m) => m.version <= 16), broken], 2), /migration 17 failed/);
  assert.equal(tables(db).includes('user_blocks'), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 17').get().n, 0);
  assert.equal(migrate(db, only17(all), 3), 1);
  db.close();
});

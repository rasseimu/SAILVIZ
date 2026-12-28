// test/migration-020.test.js — 020: レース運営(race_ops・race_committee)、区切りの 1 着ゴール(first_finish_at)、
// 記号 UFD・BFD(race_round_results の作り直し)、公開 ID(users.public_id)。
// 既存の行が 1 件も変わらないこと。node:sqlite が要る(Node >=22.5 / 24)。合成データのみ。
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
const indexes = (db, t) => Object.fromEntries(db.prepare(`PRAGMA index_list(${t})`).all()
  .map((i) => [i.name, db.prepare(`PRAGMA index_info(${i.name})`).all().map((c) => c.name).join(',')]));
const rows = (db, sql, ...a) => db.prepare(sql).all(...a).map((r) => ({ ...r }));
const cols = (db, t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);

function upTo019() {
  const db = openDb(':memory:');
  const all = loadMigrations(MIG_DIR);
  assert.ok(all.find((m) => m.version === 20), '020 がある');
  migrate(db, all.filter((m) => m.version <= 19), 1);
  return { db, all };
}
const only20 = (all) => all.filter((m) => m.version <= 20);

function seed(db) {
  db.prepare("INSERT INTO users (id, email, password_hash, name, created_at) VALUES ('u1', 'a@example.test', 'x', '合成一', 1)").run();
  db.prepare("INSERT INTO users (id, email, password_hash, name, created_at) VALUES ('u2', 'b@example.test', 'x', '合成二', 2)").run();
  db.prepare("INSERT INTO races (id, name, starts_at, visibility, created_by_user_id, created_at, updated_at, discards) VALUES ('rc1', '合成', 100, 'public', 'u1', 1, 1, 1)").run();
  db.prepare("INSERT INTO race_entries (id, race_id, user_id, boat_no, joined_at) VALUES ('re1', 'rc1', 'u1', '1', 1)").run();
  db.prepare("INSERT INTO race_entries (id, race_id, user_id, boat_no, joined_at) VALUES ('re2', 'rc1', 'u2', '2', 2)").run();
  db.prepare(`INSERT INTO race_rounds (id, race_id, starts_at, goal_at, start_line, finish_line, wind_deg, created_at, updated_at)
    VALUES ('rr1', 'rc1', 100, 200, '[[35,139],[35,139.1]]', '[[35.1,139],[35.1,139.1]]', 12, 1, 1)`).run();
  db.prepare("INSERT INTO race_round_results (round_id, entry_id, finished_ms, finish_source, code) VALUES ('rr1', 're1', 150, 'manual', NULL)").run();
  db.prepare("INSERT INTO race_round_results (round_id, entry_id, finished_ms, finish_source, code) VALUES ('rr1', 're2', 160, 'auto', 'OCS')").run();
  db.prepare("INSERT INTO race_round_results (round_id, entry_id, finished_ms, finish_source, code) VALUES ('rr1', 're3', NULL, NULL, 'DSQ')").run();
}

test('020 は表と列と索引を足し、ある行は 1 件も変えない', { skip }, () => {
  const { db, all } = upTo019();
  seed(db);
  const results = rows(db, 'SELECT * FROM race_round_results ORDER BY round_id, entry_id');
  const rounds = rows(db, 'SELECT * FROM race_rounds ORDER BY id');
  const users = rows(db, 'SELECT * FROM users ORDER BY id');
  const others = tables(db).filter((t) => !['race_round_results', 'race_rounds', 'users', 'schema_migrations'].includes(t));
  const snap = () => Object.fromEntries(others.map((t) => [t, rows(db, `SELECT * FROM ${t} ORDER BY rowid`)]));
  const otherRows = snap();
  const tablesBefore = tables(db);
  assert.equal(migrate(db, only20(all), 2), 1);

  assert.deepEqual(tables(db).filter((t) => !tablesBefore.includes(t)), ['race_committee', 'race_ops']);
  assert.equal(tables(db).includes('race_round_results_new'), false);
  assert.deepEqual(rows(db, 'SELECT * FROM race_round_results ORDER BY round_id, entry_id'), results);
  assert.deepEqual(rows(db, 'SELECT * FROM race_rounds ORDER BY id'), rounds.map((r) => ({ ...r, first_finish_at: null })));
  assert.deepEqual(rows(db, 'SELECT * FROM users ORDER BY id'), users.map((r) => ({ ...r, public_id: null })));
  assert.deepEqual(snap(), otherRows, 'ほかの表は変わらない');
  assert.equal(indexes(db, 'race_round_results').idx_race_round_results_entry, 'entry_id');
  assert.ok(Object.values(indexes(db, 'race_committee')).includes('user_id'));
  assert.deepEqual(cols(db, 'race_ops'), ['race_id', 'state', 'version', 'updated_at']);
  assert.deepEqual(cols(db, 'race_committee'), ['race_id', 'user_id', 'source', 'created_at']);
  assert.equal(migrate(db, only20(all), 3), 0);
  db.close();
});

test('020: 記号に UFD・BFD が入り、ほかの CHECK と主キーは残る', { skip }, () => {
  const { db, all } = upTo019();
  migrate(db, only20(all), 2);
  const ins = (entry, code, source = null) => db.prepare('INSERT INTO race_round_results (round_id, entry_id, code, finish_source) VALUES (?, ?, ?, ?)').run('r', entry, code, source);
  for (const [i, code] of ['DNF', 'DNS', 'OCS', 'DSQ', 'UFD', 'BFD'].entries()) ins(`e${i}`, code);
  assert.throws(() => ins('x', 'ABC'), /CHECK/);
  assert.throws(() => ins('y', null, 'guess'), /CHECK/);
  assert.throws(() => ins('e0', 'DNF'), /UNIQUE|PRIMARY/);
  db.close();
});

test('020: 運営は (race_id, user_id) が 1 行で、source は manual か team', { skip }, () => {
  const { db, all } = upTo019();
  migrate(db, only20(all), 2);
  const add = (source, user = 'u1') => db.prepare('INSERT INTO race_committee (race_id, user_id, source, created_at) VALUES (?, ?, ?, 1)').run('rc', user, source);
  add('manual');
  add('team', 'u2');
  assert.throws(() => add('manual'), /UNIQUE|PRIMARY/);
  assert.throws(() => add('other', 'u3'), /CHECK/);
  db.close();
});

test('020: 公開 ID は値がある行だけ重ならない(未割り当ての NULL はいくつでも持てる)', { skip }, () => {
  const { db, all } = upTo019();
  migrate(db, only20(all), 2);
  const user = (id, publicId) => db.prepare('INSERT INTO users (id, email, created_at, public_id) VALUES (?, ?, 1, ?)').run(id, `${id}@example.test`, publicId);
  user('a', null);
  user('b', null);
  user('c', '12345678');
  assert.throws(() => user('d', '12345678'), /UNIQUE/);
  db.close();
});

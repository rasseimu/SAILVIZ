// test/migration-018.test.js — 018: comments の作り直し(note・at_ms・attributes・race_id)と comment_mentions。
// 既存の行・索引が残ること、コメントを消すと宛先も消えること。node:sqlite が要る(Node >=22.5 / 24)。合成データのみ。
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

const OLD_COLS = ['id', 'org_id', 'target_type', 'target_id', 'position_ms', 'tag', 'text', 'author_user_id', 'created_at', 'updated_at'];
const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
const indexCols = (db, t) => Object.fromEntries(db.prepare(`PRAGMA index_list(${t})`).all()
  .map((i) => [i.name, db.prepare(`PRAGMA index_info(${i.name})`).all().map((c) => c.name).join(',')]));
const rows = (db, sql, ...a) => db.prepare(sql).all(...a).map((r) => ({ ...r }));
const insert = (db, over = {}) => {
  const r = { id: 'c1', org_id: null, target_type: 'day', target_id: 'd', position_ms: null, tag: null, text: 't', author_user_id: 'u1', created_at: 1, updated_at: 1, ...over };
  const keys = Object.keys(r);
  db.prepare(`INSERT INTO comments (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => r[k]));
};
const mention = (db, comment, user) => db.prepare('INSERT INTO comment_mentions (comment_id, user_id) VALUES (?, ?)').run(comment, user);

function upTo017() {
  const db = openDb(':memory:');
  const all = loadMigrations(MIG_DIR);
  assert.ok(all.find((m) => m.version === 18), '018 がある');
  migrate(db, all.filter((m) => m.version <= 17), 1);
  return { db, all };
}
const only18 = (all) => all.filter((m) => m.version <= 18);
function seed(db) {
  insert(db, { id: 'cm_b', org_id: 'o1', target_type: 'day', target_id: 'pd1', tag: 'good', created_at: 30, updated_at: 31 });
  insert(db, { id: 'cm_a', org_id: 'o1', target_type: 'session', target_id: 's1', tag: 'issue', created_at: 10, updated_at: 10 });
  insert(db, { id: 'cm_c', target_type: 'video', target_id: 'v1', position_ms: 1500, author_user_id: 'u2', created_at: 20, updated_at: 22 });
  db.prepare("INSERT INTO reports (id, target_type, target_id, reporter_user_id, reason, created_at) VALUES ('rp1', 'comment', 'cm_a', 'u2', 'r', 1)").run();
}

test('018 は comment_mentions を足し、comments の行・列・索引をそのまま移す(既存の行は at_ms・race_id が NULL、attributes が [])', { skip }, () => {
  const { db, all } = upTo017();
  seed(db);
  const before = rows(db, `SELECT rowid, ${OLD_COLS.join(', ')} FROM comments ORDER BY rowid`);
  const others = tables(db).filter((t) => !['comments', 'schema_migrations'].includes(t));
  const snap = () => Object.fromEntries(others.map((t) => [t, rows(db, `SELECT * FROM ${t} ORDER BY rowid`)]));
  const otherRows = snap();
  const tablesBefore = tables(db);
  assert.equal(migrate(db, only18(all), 2), 1);

  assert.deepEqual(tables(db).filter((t) => !tablesBefore.includes(t)), ['comment_mentions']);
  assert.equal(tables(db).includes('comments_new'), false);
  assert.deepEqual(rows(db, `SELECT rowid, ${OLD_COLS.join(', ')} FROM comments ORDER BY rowid`), before);
  assert.deepEqual(rows(db, 'SELECT at_ms, attributes, race_id FROM comments'), Array(3).fill({ at_ms: null, attributes: '[]', race_id: null }));
  assert.deepEqual(snap(), otherRows, 'ほかの表は変わらない');
  assert.deepEqual(db.prepare('PRAGMA table_info(comments)').all().map((c) => c.name), [...OLD_COLS, 'at_ms', 'attributes', 'race_id']);
  assert.equal(indexCols(db, 'comments').idx_comments_target, 'target_type,target_id,created_at');
  assert.equal(indexCols(db, 'comments').idx_comments_author, 'author_user_id,created_at');
  assert.equal(migrate(db, only18(all), 3), 0);
  db.close();
});

test('018: target_type に note が入り、ほかの CHECK(tag・position_ms・NOT NULL・主キー)は残る', { skip }, () => {
  const { db, all } = upTo017();
  migrate(db, only18(all), 2);
  insert(db, { id: 'n1', target_type: 'note', target_id: 'u1' });
  assert.throws(() => insert(db, { id: 'x1', target_type: 'race' }), /CHECK/);
  assert.throws(() => insert(db, { id: 'x2', tag: 'bad' }), /CHECK/);
  assert.throws(() => insert(db, { id: 'x3', target_type: 'video', position_ms: -1 }), /CHECK/);
  assert.throws(() => insert(db, { id: 'x4', text: null }), /NOT NULL/);
  assert.throws(() => insert(db, { id: 'x5', attributes: null }), /NOT NULL/);
  assert.throws(() => insert(db, { id: 'n1' }), /UNIQUE|PRIMARY/);
  db.close();
});

test('018: comment_mentions は (comment_id, user_id) が主キーで、user_id に索引がある', { skip }, () => {
  const { db, all } = upTo017();
  migrate(db, only18(all), 2);
  assert.deepEqual(db.prepare('PRAGMA table_info(comment_mentions)').all().map((c) => [c.name, c.type, c.notnull, c.pk]), [
    ['comment_id', 'TEXT', 1, 1], ['user_id', 'TEXT', 1, 2],
  ]);
  assert.ok(Object.values(indexCols(db, 'comment_mentions')).includes('user_id'));
  insert(db);
  mention(db, 'c1', 'u2');
  assert.throws(() => mention(db, 'c1', 'u2'), /UNIQUE|PRIMARY/);
  mention(db, 'c1', 'u3');
  db.close();
});

test('018: コメントを消すと、そのコメントの宛先もトリガーで消える(ほかのコメントの宛先は残る)', { skip }, () => {
  const { db, all } = upTo017();
  seed(db);
  migrate(db, only18(all), 2);
  mention(db, 'cm_a', 'u2'); mention(db, 'cm_a', 'u3'); mention(db, 'cm_b', 'u2'); mention(db, 'cm_c', 'u1');
  db.prepare("DELETE FROM comments WHERE target_type = 'session' AND target_id = 's1'").run();
  assert.deepEqual(rows(db, 'SELECT comment_id, user_id FROM comment_mentions ORDER BY comment_id'), [
    { comment_id: 'cm_b', user_id: 'u2' }, { comment_id: 'cm_c', user_id: 'u1' },
  ]);
  db.prepare('DELETE FROM comments').run();
  assert.equal(rows(db, 'SELECT * FROM comment_mentions').length, 0);
  db.close();
});

test('018 が途中で失敗したら戻り、comments は元のまま(直したものは当たる)', { skip }, () => {
  const { db, all } = upTo017();
  seed(db);
  const before = rows(db, 'SELECT * FROM comments ORDER BY rowid');
  const m18 = all.find((m) => m.version === 18);
  const broken = { ...m18, sql: `${m18.sql}\nCREATE TABLE comment_mentions (id TEXT);` };
  assert.throws(() => migrate(db, [...all.filter((m) => m.version <= 17), broken], 2), /migration 18 failed/);
  assert.equal(tables(db).includes('comment_mentions'), false);
  assert.equal(tables(db).includes('comments_new'), false);
  assert.deepEqual(rows(db, 'SELECT * FROM comments ORDER BY rowid'), before);
  assert.equal(indexCols(db, 'comments').idx_comments_target, 'target_type,target_id,created_at');
  assert.equal(migrate(db, only18(all), 3), 1);
  db.close();
});

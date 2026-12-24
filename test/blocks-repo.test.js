// test/blocks-repo.test.js — ブロックの DB 窓口(server/repos/blocksRepo.js)。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const [major] = process.versions.node.split('.').map(Number);
const skip = major >= 24 ? undefined : 'node:sqlite(Node >=24)が要る';
const MIG_DIR = fileURLToPath(new URL('../server/db/migrations/', import.meta.url));

async function repoOf() {
  const { openDb } = await import('../server/db/connection.js');
  const { migrate, loadMigrations } = await import('../server/db/migrate.js');
  const { createBlocksRepo } = await import('../server/repos/blocksRepo.js');
  const db = openDb(':memory:');
  migrate(db, loadMigrations(MIG_DIR));
  return { db, blocks: createBlocksRepo({ db }) };
}
const count = (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM user_blocks').get().n);

test('add: 新しい行は { id, created: true }。同じ組は何も足さず { 同じ id, created: false }', { skip }, async () => {
  const { db, blocks } = await repoOf();
  const r = blocks.add('u1', 'u2', 100);
  assert.deepEqual(Object.keys(r).sort(), ['created', 'id']);
  assert.equal(r.created, true);
  assert.match(r.id, /^bl_[0-9a-f]{24}$/);
  assert.deepEqual({ ...db.prepare('SELECT * FROM user_blocks WHERE id = ?').get(r.id) }, { id: r.id, blocker_user_id: 'u1', blocked_user_id: 'u2', created_at: 100, label: null });
  assert.deepEqual(blocks.add('u1', 'u2', 200), { id: r.id, created: false });
  assert.equal(count(db), 1);
  assert.equal(db.prepare('SELECT created_at FROM user_blocks').get().created_at, 100, '作った時刻は変えない');
  // 向きが逆・相手が違えば別の行
  const rev = blocks.add('u2', 'u1', 300);
  const other = blocks.add('u1', 'u3', 300);
  assert.equal(rev.created && other.created, true);
  assert.equal(new Set([r.id, rev.id, other.id]).size, 3);
  db.close();
});

test('add: 自分自身は入れない', { skip }, async () => {
  const { db, blocks } = await repoOf();
  assert.throws(() => blocks.add('u1', 'u1', 1), /自分/);
  assert.equal(count(db), 0);
  db.close();
});

test('list: 自分のブロックだけ、新しい順(同じ時刻は後に入れたほうが先)。{ id, blockedUserId, createdAt, label }', { skip }, async () => {
  const { db, blocks } = await repoOf();
  const a = blocks.add('u1', 'u2', 100); const b = blocks.add('u1', 'u3', 200); const c = blocks.add('u1', 'u4', 200);
  blocks.add('u9', 'u2', 999);
  assert.deepEqual(blocks.list('u1'), [
    { id: c.id, blockedUserId: 'u4', createdAt: 200, label: null },
    { id: b.id, blockedUserId: 'u3', createdAt: 200, label: null },
    { id: a.id, blockedUserId: 'u2', createdAt: 100, label: null },
  ]);
  assert.deepEqual(blocks.list('nobody'), []);
  db.close();
});

test('remove: 自分のブロックだけ消せる(ほかの人のもの・無いものは false で、何も消さない)', { skip }, async () => {
  const { db, blocks } = await repoOf();
  const mine = blocks.add('u1', 'u2', 1); const theirs = blocks.add('u9', 'u2', 1);
  assert.equal(blocks.remove('u1', theirs.id), false);
  assert.equal(blocks.remove('u1', 'bl_nothing'), false);
  assert.equal(count(db), 2);
  assert.equal(blocks.remove('u1', mine.id), true);
  assert.equal(blocks.remove('u1', mine.id), false);
  assert.equal(count(db), 1);
  // 消したあとは、同じ人をもう一度ブロックできる(新しい id)
  const again = blocks.add('u1', 'u2', 5);
  assert.equal(again.created, true);
  assert.notEqual(again.id, mine.id);
  db.close();
});

test('blockedBy: ブロックした相手の userId の Set(無ければ空の Set)。向きは blocker → blocked だけ', { skip }, async () => {
  const { db, blocks } = await repoOf();
  blocks.add('u1', 'u2', 1); blocks.add('u1', 'u3', 2); blocks.add('u2', 'u9', 3);
  const s = blocks.blockedBy('u1');
  assert.ok(s instanceof Set);
  assert.deepEqual([...s].sort(), ['u2', 'u3']);
  assert.equal(s.has('u9'), false);
  assert.deepEqual([...blocks.blockedBy('u3')], []);
  assert.deepEqual([...blocks.blockedBy(null)], []);
  assert.deepEqual([...blocks.blockedBy(undefined)], []);
  db.close();
});

test('eraseUser: その人がブロックした行とされた行を消し、ほかの組は残す', { skip }, async () => {
  const { db, blocks } = await repoOf();
  blocks.add('u1', 'u2', 1); blocks.add('u3', 'u1', 2); blocks.add('u2', 'u3', 3); blocks.add('u3', 'u2', 4);
  blocks.eraseUser('u1');
  assert.deepEqual(db.prepare('SELECT blocker_user_id AS a, blocked_user_id AS b FROM user_blocks ORDER BY created_at').all().map((r) => [r.a, r.b]), [['u2', 'u3'], ['u3', 'u2']]);
  blocks.eraseUser('nobody');
  assert.equal(count(db), 2);
  db.close();
});

test('label: 名前を出さないブロックの印。新しい行に付けられ、名前を出してよい対象から足し直すと外れる(逆はしない)', { skip }, async () => {
  const { db, blocks } = await repoOf();
  const hidden = blocks.add('u1', 'u2', 1, 'レースの作成者');
  assert.deepEqual(blocks.list('u1'), [{ id: hidden.id, blockedUserId: 'u2', createdAt: 1, label: 'レースの作成者' }]);
  // 同じ印で足し直しても、別の印で足し直しても、印は変わらない(名前を出してよい対象からでなければ外れない)
  assert.deepEqual(blocks.add('u1', 'u2', 2, 'レースの作成者'), { id: hidden.id, created: false });
  assert.deepEqual(blocks.add('u1', 'u2', 3, '動画の投稿者'), { id: hidden.id, created: false });
  assert.equal(blocks.list('u1')[0].label, 'レースの作成者');
  // 名前を出してよい対象(印なし)から足し直すと、印が外れる。時刻・id は変わらない
  assert.deepEqual(blocks.add('u1', 'u2', 4), { id: hidden.id, created: false });
  assert.deepEqual(blocks.list('u1'), [{ id: hidden.id, blockedUserId: 'u2', createdAt: 1, label: null }]);
  // 一度名前が出たブロックは、印つきで足し直しても印を付け直さない
  assert.deepEqual(blocks.add('u1', 'u2', 5, 'レースの作成者'), { id: hidden.id, created: false });
  assert.equal(blocks.list('u1')[0].label, null);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM user_blocks').get().n), 1);
  db.close();
});

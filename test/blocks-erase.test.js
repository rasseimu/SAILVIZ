// test/blocks-erase.test.js — 退会(DELETE /api/me)で、ブロックした行とされた行が残らない。ほかの人の組は残る。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, clock } from './helpers/apiHarness.js';

const FAST = { N: 1024, r: 8, p: 3, keyLen: 32, saltLen: 16 };
const PW = 'pw-secret-1';

async function setup() {
  const h = await startApi({ authOptions: { now: () => clock, hashParams: FAST } });
  const { hashPassword } = await import('../server/domain/password.js');
  const hash = await hashPassword(PW, FAST);
  const users = [h.mkUser(), h.mkUser(), h.mkUser(), h.mkUser()];
  for (const u of users) h.accounts.updateUser(u.user.id, { passwordHash: hash });
  const rows = () => h.db.prepare('SELECT blocker_user_id AS a, blocked_user_id AS b FROM user_blocks ORDER BY rowid').all().map((r) => [r.a, r.b]);
  const leave = async (u) => { const r = await h.call('DELETE', '/api/me', u.tok, { password: PW }); assert.equal(r.status, 200, await r.text()); };
  return { h, users, rows, leave };
}
let seq = 0;
const mkRace = (h, by) => {
  seq += 1;
  const id = `er_${seq}`;
  h.db.prepare("INSERT INTO races (id, name, starts_at, visibility, created_by_user_id, created_at, updated_at) VALUES (?, 'テスト大会', 1, 'public', ?, 1, 1)").run(id, by.user.id);
  return id;
};

test('退会: その人がブロックした行・された行が消え、ほかの人どうしの組は残る(ブロックされていた人の応答にも出なくなる)', { skip }, async () => {
  const { h, users: [a, b, c, d], rows, leave } = await setup();
  try {
    const A = a.user.id; const B = b.user.id; const C = c.user.id; const D = d.user.id;
    const post = async (u, by) => assert.ok([200, 201].includes((await h.call('POST', '/api/blocks', u.tok, { targetType: 'race', targetId: mkRace(h, by) })).status));
    await post(a, b); await post(b, c); await post(c, a); await post(c, d); await post(d, c);
    assert.deepEqual(rows(), [[A, B], [B, C], [C, A], [C, D], [D, C]]);
    await leave(b); // b がブロックした行(b→c)と、された行(a→b)
    assert.deepEqual(rows(), [[C, A], [C, D], [D, C]]);
    await leave(a); // a がされた行(c→a)
    assert.deepEqual(rows(), [[C, D], [D, C]]);
    assert.deepEqual((await (await h.call('GET', '/api/blocks', c.tok)).json()).blocks.map((x) => x.displayName), ['レースの作成者']); // 全体公開のレースから作ったので、名前は出ない
    assert.deepEqual([...h.blocks.blockedBy(C)], [D]);
    await leave(c);
    assert.deepEqual(rows(), []);
  } finally { await h.close(); }
});

test('退会: ブロックが 1 件も無い人でも退会できる', { skip }, async () => {
  const { h, users: [a], rows, leave } = await setup();
  try {
    await leave(a);
    assert.deepEqual(rows(), []);
  } finally { await h.close(); }
});

test('eraseUserData を直接呼んでも、ブロックの行(した・された)が消える', { skip }, async () => {
  const { h } = await setup();
  try {
    const { eraseUserData } = await import('../server/db/eraseUserData.js');
    h.blocks.add('u1', 'u2', 1); h.blocks.add('u3', 'u1', 2); h.blocks.add('u2', 'u3', 3);
    eraseUserData(h.db, { userId: 'u1', now: 10 });
    assert.deepEqual(h.db.prepare('SELECT blocker_user_id AS a, blocked_user_id AS b FROM user_blocks').all().map((r) => [r.a, r.b]), [['u2', 'u3']]);
  } finally { await h.close(); }
});

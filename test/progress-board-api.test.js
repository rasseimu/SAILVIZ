// test/progress-board-api.test.js — 023: 部員に見せる目標・反省、目標・反省へのコメント、練習進捗の一覧。合成データのみ。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { startApi, skip } from './helpers/apiHarness.js';

let h;
before(async () => { if (!skip) h = await startApi(); });
after(async () => { if (h) await h.close(); });
const json = async (r, status = 200) => { assert.equal(r.status, status, await r.clone().text()); return r.json(); };
const goal = (u, date, text, orgId) => h.call('PUT', `/api/me/practice-goals/${date}`, u.tok, { text, ...(orgId ? { orgId } : {}) });
const post = (u, body) => h.call('POST', '/api/comments', u.tok, body);
const note = async (u, text, extra = {}) => json(await post(u, { targetType: 'note', text, practiceDate: '2027-01-09', ...extra }), 201);
const board = async (u, org) => json(await h.call('GET', `/api/orgs/${org.id}/progress-board`, u.tok));
const count = (sql, ...a) => Number(h.db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get(...a).n);
const setup = (n = 2) => { const us = Array.from({ length: n }, () => h.mkUser()); return [...us, h.mkOrg(...us)]; };

test('印のある目標と反省だけが部員に見える。印の無い分は本人だけ', { skip }, async () => {
  const [a, b, org] = setup();
  await json(await goal(a, '2027-01-09', '見せる', org.id));
  await json(await goal(a, '2027-01-02', '自分だけ'));
  await note(a, '見せる反省', { orgId: org.id, attributes: ['upwind'] });
  await note(a, '自分だけの反省');
  const mine = await board(a, org);
  assert.equal(mine.me, a.user.id);
  assert.deepEqual(mine.goals.map((g) => [g.date, g.text, g.shared]), [['2027-01-09', '見せる', true], ['2027-01-02', '自分だけ', false]]);
  assert.deepEqual(mine.items.map((i) => [i.text, i.shared]).sort(), [['自分だけの反省', false], ['見せる反省', true]].sort());
  const seen = await board(b, org);
  assert.deepEqual(seen.goals.map((g) => [g.userId, g.text]), [[a.user.id, '見せる']]);
  assert.deepEqual(seen.items.map((i) => [i.userIds, i.kind, i.date, i.text, i.attributes, i.canDelete]), [[[a.user.id], 'note', '2027-01-09', '見せる反省', ['upwind'], false]]);
});

test('印の無い書き方(古い版のアプリ)で目標を直すと、本人だけに戻る', { skip }, async () => {
  const [a, b, org] = setup();
  await goal(a, '2027-01-09', '見せる', org.id);
  await goal(a, '2027-01-09', '直した');
  assert.deepEqual((await board(b, org)).goals, []);
  assert.equal((await board(a, org)).goals[0].shared, false);
});

test('組織の外・ほかの組織・未ログインには出ない。所属しない組織には見せられない', { skip }, async () => {
  const [a, b, org] = setup(); const z = h.mkUser(); const other = h.mkOrg(z, a);
  await goal(a, '2027-01-09', '見せる', org.id);
  const n = await note(a, '反省', { orgId: org.id });
  assert.equal((await h.call('GET', `/api/orgs/${org.id}/progress-board`, z.tok)).status, 404);
  assert.equal((await h.call('GET', `/api/orgs/${org.id}/progress-board`)).status, 401);
  assert.deepEqual(await board(z, other), { me: z.user.id, goals: [], items: [] });
  assert.deepEqual((await board(a, other)).goals, []); // 別の組織に見せた分は、この組織の一覧に出さない
  assert.equal((await post(z, { targetType: 'comment', targetId: n.id, text: 'x' })).status, 404);
  assert.equal((await post(z, { targetType: 'goal', targetId: `${a.user.id}:2027-01-09`, text: 'x' })).status, 404);
  assert.equal((await goal(b, '2027-01-09', 'x', other.id)).status, 404);
  assert.equal((await post(b, { targetType: 'note', text: 'x', orgId: other.id })).status, 404);
});

test('目標と反省にコメントできる。本人だけの分と、返信への返信はできない', { skip }, async () => {
  const [a, b, org] = setup();
  await goal(a, '2027-01-09', '目標', org.id); await goal(a, '2027-01-02', '自分だけ');
  const n = await note(a, '反省', { orgId: org.id }); const priv = await note(a, '自分だけ');
  const g1 = await json(await post(b, { targetType: 'goal', targetId: `${a.user.id}:2027-01-09`, text: '目標へ' }), 201);
  const c1 = await json(await post(b, { targetType: 'comment', targetId: n.id, text: '反省へ' }), 201);
  assert.equal((await post(b, { targetType: 'goal', targetId: `${a.user.id}:2027-01-02`, text: 'x' })).status, 404);
  assert.equal((await post(b, { targetType: 'comment', targetId: priv.id, text: 'x' })).status, 404);
  assert.equal((await post(a, { targetType: 'comment', targetId: c1.id, text: 'x' })).status, 404);
  assert.equal((await post(b, { targetType: 'comment', targetId: n.id, text: 'x', attributes: ['foiling'] })).status, 422);
  assert.equal((await post(b, { targetType: 'comment', targetId: n.id, text: 'x', tag: 'good' })).status, 422);
  assert.equal((await post(b, { targetType: 'comment', targetId: n.id, text: 'x', mentions: [a.user.id] })).status, 422);
  const v = await board(a, org);
  assert.deepEqual(v.goals[0].comments.map((c) => [c.id, c.text, c.author.userId, c.canDelete]), [[g1.id, '目標へ', b.user.id, true]]); // a は管理者
  assert.deepEqual(v.items.find((i) => i.id === n.id).comments.map((c) => c.text), ['反省へ']);
  // アプリの反省の一覧には出ない(知らない種類を渡さない)
  const feed = await json(await h.call('GET', '/api/me/reflection-feed?group=day', b.tok));
  assert.deepEqual(feed.items, []);
  // 部員は、ほかの人の反省そのものを直せず消せない
  assert.equal((await h.call('PATCH', `/api/comments/${n.id}`, b.tok, { text: 'x' })).status, 404);
  assert.equal((await h.call('DELETE', `/api/comments/${n.id}`, b.tok)).status, 404);
  assert.equal((await h.call('DELETE', `/api/comments/${g1.id}`, b.tok)).status, 204);
});

test('目標・反省へのコメントに種類を付けられ、書いた本人だけが直せる', { skip }, async () => {
  const [a, b, org] = setup();
  await goal(a, '2027-01-09', '目標', org.id);
  const n = await note(a, '反省', { orgId: org.id, attributes: ['start'] });
  const g1 = await json(await post(b, { targetType: 'goal', targetId: `${a.user.id}:2027-01-09`, text: '目標へ', attributes: ['start'] }), 201);
  const c1 = await json(await post(b, { targetType: 'comment', targetId: n.id, text: '反省へ', attributes: ['upwind', 'start'] }), 201);
  const seen = async (u) => { const v = await board(u, org); return [v.goals[0].comments[0], v.items[0].comments[0]].map((c) => [c.text, c.attributes, c.canEdit]); };
  assert.deepEqual((await board(a, org)).items[0].attributes, ['start']);
  assert.deepEqual(await seen(b), [['目標へ', ['start'], true], ['反省へ', ['start', 'upwind'], true]]);
  assert.deepEqual((await seen(a)).map((x) => x[2]), [false, false]);
  await json(await h.call('PATCH', `/api/comments/${g1.id}`, b.tok, { text: '直した', attributes: [] }));
  await json(await h.call('PATCH', `/api/comments/${c1.id}`, b.tok, { text: '反省へ', attributes: ['tactics'] }));
  assert.equal((await h.call('PATCH', `/api/comments/${c1.id}`, a.tok, { attributes: ['rig'] })).status, 403);
  assert.deepEqual(await seen(b), [['直した', [], true], ['反省へ', ['tactics'], true]]);
});

test('練習に付いたコメントは、宛先の人のところに出る。見せた反省は通報もできる', { skip }, async () => {
  const [a, b, org] = setup();
  const { dayId } = await h.call('GET', '/api/me', a.tok).then(() => {
    h.db.prepare("INSERT INTO practice_days (id, org_id, date, created_at, updated_at) VALUES ('pd_pb', ?, '2027-01-09', 1, 1)").run(org.id);
    return { dayId: 'pd_pb' };
  });
  await json(await post(b, { targetType: 'day', targetId: dayId, text: 'コーチから', mentions: [a.user.id], attributes: ['tactics'] }), 201);
  const [i] = (await board(b, org)).items;
  assert.deepEqual([i.userIds, i.kind, i.date, i.author.userId], [[a.user.id], 'comment', '2027-01-09', b.user.id]);
  const n = await note(a, '反省', { orgId: org.id });
  const p = await note(a, '自分だけ');
  const report = (id) => h.call('POST', '/api/reports', b.tok, { targetType: 'comment', targetId: id, reason: 'てすと' });
  assert.ok((await report(n.id)).ok);
  assert.equal((await report(p.id)).status, 404);
});

test('ブロックした人の目標・反省・コメントは出ない。部員でなくなった人の分も出ない', { skip }, async () => {
  const [a, b, c, org] = setup(3);
  await goal(a, '2027-01-09', '目標', org.id);
  const n = await note(a, '反省', { orgId: org.id });
  await post(b, { targetType: 'comment', targetId: n.id, text: 'bから' });
  await h.call('POST', '/api/blocks', c.tok, { targetType: 'comment', targetId: h.db.prepare("SELECT id FROM comments WHERE text = 'bから'").get().id });
  assert.deepEqual((await board(c, org)).items[0].comments, []);
  h.db.prepare('DELETE FROM org_members WHERE org_id = ? AND user_id = ?').run(org.id, a.user.id);
  const v = await board(b, org);
  assert.deepEqual([v.goals, v.items], [[], []]);
});

test('目標・反省を消すと、付いたコメントも消える。退会でも残らない', { skip }, async () => {
  const [a, b, org] = setup();
  const on = (id) => count('comments WHERE target_id = ?', id);
  const gid = `${b.user.id}:2027-01-09`;
  await goal(b, '2027-01-09', '目標', org.id);
  await post(a, { targetType: 'goal', targetId: gid, text: 'x' });
  const n = await note(b, '反省', { orgId: org.id });
  await post(a, { targetType: 'comment', targetId: n.id, text: 'x' });
  assert.deepEqual([on(gid), on(n.id)], [1, 1]);
  await goal(b, '2027-01-09', '');
  assert.equal((await h.call('DELETE', `/api/comments/${n.id}`, b.tok)).status, 204);
  assert.deepEqual([on(gid), on(n.id)], [0, 0]);
  await goal(b, '2027-01-09', '目標', org.id);
  const n2 = await note(b, '反省', { orgId: org.id });
  await post(a, { targetType: 'goal', targetId: gid, text: 'x' });
  await post(a, { targetType: 'comment', targetId: n2.id, text: 'x' });
  const { eraseUserData } = await import('../server/db/eraseUserData.js');
  eraseUserData(h.db, { userId: b.user.id, now: 1 });
  assert.deepEqual([on(gid), on(n2.id)], [0, 0]);
});

test('移行: 022 までの行はそのまま残り、既存の目標と反省は本人だけのまま', { skip }, async () => {
  const { openDb } = await import('../server/db/connection.js');
  const { migrate, loadMigrations } = await import('../server/db/migrate.js');
  const all = loadMigrations(fileURLToPath(new URL('../server/db/migrations/', import.meta.url)));
  const db = openDb(':memory:');
  migrate(db, all.filter((m) => m.version <= 22));
  db.exec(`INSERT INTO comments (id, target_type, target_id, text, author_user_id, created_at, updated_at, at_ms, attributes, race_id, practice_date) VALUES
    ('n1','note','u1','反省','u1',1,2,NULL,'["rig"]',NULL,'2026-12-27');
    INSERT INTO comments (id, org_id, target_type, target_id, text, author_user_id, created_at, updated_at, at_ms, race_id) VALUES ('d1','o1','day','pd1','x','u2',3,4,5,'r1');
    INSERT INTO comment_mentions VALUES ('d1','u1');
    INSERT INTO practice_goals VALUES ('u1','2026-12-27','目標',9);`);
  const before = db.prepare('SELECT * FROM comments ORDER BY id').all();
  migrate(db, all);
  assert.deepEqual(db.prepare('SELECT * FROM comments ORDER BY id').all(), before);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM comment_mentions').get().n, 1);
  assert.equal(db.prepare('SELECT org_id FROM practice_goals').get().org_id, null);
  db.exec("DELETE FROM comments WHERE id = 'd1'");
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM comment_mentions').get().n, 0);
});

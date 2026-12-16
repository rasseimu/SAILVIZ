// test/delete-own-only.test.js — アカウントが消せるのは自分が作った記録・反省・コメントだけ(2026-12-16 利用者決定)。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, T0 } from './helpers/apiHarness.js';
import { canRemoveComment } from '../src/progressstore.js';

const orgH = (o) => ({ 'x-sailviz-org': o.id });
const proj = (over = {}) => ({ version: 1, tracks: [], events: [], marks: [], pins: [], videos: [], reflections: [], practiceDate: T0, ...over });
const NAME = 'sailviz-20261026-0900.sailviz.json';
const setup = async () => {
  const h = await startApi(); const a = h.mkUser(); const b = h.mkUser(); const org = h.mkOrg(a, b); // a が管理者
  const get = async (p, u) => (await h.call('GET', p, u.tok, undefined, orgH(org))).json();
  const put = async (p, u, body) => (await h.call('PUT', p, u.tok, body, orgH(org))).status;
  const del = async (p, u) => (await h.call('DELETE', p, u.tok, undefined, orgH(org))).status;
  const make = async (u, project) => (await (await h.call('POST', '/api/projects', u.tok, { name: NAME, project }, orgH(org))).json()).id;
  return { h, a, b, org, get, put, del, make };
};

test('Web の反省: 自分が作ったものだけ消える。ほかの人・以前のデータは残る(管理者も消せない)', { skip }, async () => {
  const { h, a, b, org, get, put, make } = await setup();
  try {
    const id = h.repo.createProject(proj({ reflections: [{ id: 'old', text: '以前' }] }), { name: NAME, orgId: org.id }).id;
    for (const [u, rid] of [[a, 'ra'], [b, 'rb']]) {
      const p = await get(`/api/projects/${id}`, u);
      assert.equal(await put(`/api/projects/${id}`, u, { ...p, reflections: [...p.reflections, { id: rid, text: rid }] }), 200);
    }
    const p = await get(`/api/projects/${id}`, a);
    assert.deepEqual(p._lockedReflections, ['old', 'rb']);
    assert.equal(await put(`/api/projects/${id}`, a, { ...p, reflections: [] }), 200);
    const after = await get(`/api/projects/${id}`, b);
    assert.deepEqual(after.reflections.map((r) => r.id), ['old', 'rb']);
    assert.deepEqual(after._lockedReflections, ['old']);
    assert.ok(!('_lockedReflections' in JSON.parse(h.db.prepare('SELECT web_state FROM practice_days WHERE id = ?').get(id).web_state)));
    assert.ok(make);
  } finally { await h.close(); }
});

test('練習: 全部自分が作ったものだけ消せる。一覧の canDelete も同じ', { skip }, async () => {
  const { h, a, b, org, get, put, del, make } = await setup();
  try {
    const id = await make(b, proj({ reflections: [{ id: 'rb', text: 'x' }] }));
    const can = async (u) => (await get('/api/summaries', u)).find((r) => r.id === id).canDelete;
    assert.equal(await can(a), false); assert.equal(await can(b), true);
    assert.equal(await del(`/api/projects/${id}`, a), 403);
    const p = await get(`/api/projects/${id}`, a);
    await put(`/api/projects/${id}`, a, { ...p, reflections: [...p.reflections, { id: 'ra', text: 'y' }] });
    assert.equal(await del(`/api/projects/${id}`, b), 403, 'ほかの人の反省が入った');
    const q = await get(`/api/projects/${id}`, a);
    await put(`/api/projects/${id}`, a, { ...q, reflections: q.reflections.filter((r) => r.id !== 'ra') });
    assert.equal(await del(`/api/projects/${id}`, b), 200);
    assert.ok(org);
  } finally { await h.close(); }
});

test('名前で結び付いただけの旧データは、本人でも消せない(API・Web とも)', { skip }, async () => {
  const { h, b, org, get, put, del } = await setup();
  try {
    const id = h.repo.createProject(proj({ tracks: [{ id: 't', name: '1', points: [{ t: 1, lat: 1, lon: 1 }] }], reflections: [{ id: 'old', text: '以前', people: ['旧一郎'] }] }), { name: NAME, orgId: org.id }).id;
    h.db.prepare("UPDATE rec_sessions SET legacy_owner_name = '旧一郎'").run();
    h.accounts.reattachLegacy({ orgId: org.id, userId: b.user.id, legacyName: '旧一郎' });
    const sid = h.db.prepare('SELECT id FROM rec_sessions').get().id;
    // 本文に自分の ID を書き足しても、作った人にはならない
    const p = await get(`/api/projects/${id}`, b);
    await put(`/api/projects/${id}`, b, { ...p, reflections: [{ ...p.reflections[0], authorUserId: b.user.id }] });
    assert.equal(await put(`/api/projects/${id}`, b, { ...p, reflections: [] }), 200);
    assert.equal(await del('/api/me/reflections/old', b), 403);
    assert.equal(await del(`/api/sessions/${sid}`, b), 403);
    assert.equal(await del(`/api/projects/${id}`, b), 403);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM reflections').get().n, 1);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM tracks').get().n, 1);
  } finally { await h.close(); }
});

test('進捗のコメント: 自分のだけ消える。ほかの人・以前のもの・書いた人の印は守る。カードの削除は本人の反省だけ', { skip }, async () => {
  const { h, a, b, org, get, put } = await setup();
  try {
    await h.call('PUT', '/api/me/reflections/rb', b.tok, { text: 'x', people: [], practice: { startMs: T0 }, notes: {}, createdAt: T0, visibility: 'org' }, orgH(org));
    h.repo.writeOverlay('progress', { rb: { issueStage: 1, comments: { goal: [{ text: '以前', ts: 1, author: '旧' }] } } });
    const path = '/api/overlays/progress';
    const add = async (u, text) => {
      const cur = await get(path, u);
      cur.rb.comments.goal.push({ text, ts: Date.now(), author: u.user.name, authorUserId: 'u_forged' });
      return put(path, u, cur);
    };
    assert.equal(await add(a, '偽の印つき'), 200);
    assert.equal((await get(path, a)).rb.comments.goal.length, 1, '利用者が付けた印のあるコメントは受け取らない');
    for (const u of [a, b]) {
      const cur = await get(path, u);
      cur.rb.comments.goal.push({ text: `c-${u.user.name}`, ts: Date.now(), author: u.user.name });
      assert.equal(await put(path, u, cur), 200);
    }
    const goal = (await get(path, a)).rb.comments.goal;
    assert.deepEqual(goal.map((c) => c.byUserId ?? null), [null, a.user.id, b.user.id]);
    assert.deepEqual(goal.map((c) => canRemoveComment(c, a.user.id)), [false, true, false]);
    assert.deepEqual(goal.map((c) => canRemoveComment(c, '-')), [false, false, false]);
    // b の印を自分に書き換えて送っても、消す権利は移らない
    await put(path, a, { rb: { issueStage: 1, comments: { goal: goal.map((c) => ({ ...c, byUserId: a.user.id })) } } });
    assert.equal(await put(path, a, { rb: { issueStage: 2, deleted: { goal: true }, comments: {} } }), 200);
    let e = (await get(path, b)).rb;
    assert.deepEqual(e.comments.goal.map((c) => c.text), ['以前', `c-${b.user.name}`]);
    assert.equal(e.deleted, undefined, 'ほかの人の反省のカードは消せない');
    assert.equal(e.issueStage, 2, '書き換えはできる');
    // 古い画面(消す前の一覧)から保存しても、本人が消したコメントは戻らない
    await put(path, b, { rb: { ...e, comments: { goal } } });
    assert.equal((await get(path, b)).rb.comments.goal.length, 2);
    // 項目ごと送らなくても、ほかの人のものは残る
    assert.equal(await put(path, a, {}), 200);
    e = (await get(path, b)).rb;
    assert.equal(e.comments.goal.length, 2); assert.equal(e.issueStage, 2);
    // 本人は自分の反省のカードを消せる
    await put(path, b, { rb: { ...e, deleted: { goal: true } } });
    assert.deepEqual((await get(path, b)).rb.deleted, { goal: true });
  } finally { await h.close(); }
});

test('014: 本人が作ったと確かな行だけ、作った人を埋める', { skip }, async () => {
  const { readFileSync } = await import('node:fs');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE practice_days (id TEXT); CREATE TABLE rec_sessions (id TEXT, owner_user_id TEXT, legacy_owner_name TEXT);
    CREATE TABLE reflections (id TEXT, author_user_id TEXT, body TEXT);
    INSERT INTO rec_sessions VALUES ('app','u1',NULL),('linked','u1','旧'),('web',NULL,NULL);
    INSERT INTO reflections VALUES ('app','u1','{"authorUserId":"u1"}'),('linked','u1','{}'),('other','u1','{"authorUserId":"u2"}'),('broken','u1','{'),('web',NULL,'{}');`);
  db.exec(readFileSync(new URL('../server/db/migrations/014_created_by.sql', import.meta.url), 'utf8'));
  for (const t of ['rec_sessions', 'reflections']) {
    assert.deepEqual(db.prepare(`SELECT id FROM ${t} WHERE created_by_user_id = 'u1'`).all().map((r) => r.id), ['app']);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE created_by_user_id IS NOT NULL`).get().n, 1);
  }
});

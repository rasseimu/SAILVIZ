// test/photos-api.test.js — 練習の写真(024): 登録・確定・一覧・削除・通報・ブロック・退会。R2 は偽 fetch。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { startApi, skip } from './helpers/apiHarness.js';

const DAY = '2026-10-26';
const R2 = { accountId: 'acc', bucket: 'bkt', accessKeyId: 'AK', secretAccessKey: 'SK' };
// 偽 R2: 置いた物の大きさだけを持つ。
const fakeR2 = () => {
  const st = { objects: new Map(), fail: false };
  st.fetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    if (st.fail) return new Response(null, { status: 500 });
    if (init.method === 'HEAD') {
      const size = st.objects.get(pathname);
      return size == null ? new Response(null, { status: 404 }) : new Response(null, { status: 200, headers: { 'content-length': String(size) } });
    }
    if (init.method === 'DELETE') st.objects.delete(pathname);
    return new Response(null, { status: 204 });
  };
  return st;
};
const setup = async (extra = {}) => {
  const r2 = fakeR2();
  const h = await startApi({ r2: { ...R2, fetch: r2.fetch }, ...extra });
  const admin = h.mkUser(); const a = h.mkUser(); const b = h.mkUser(); const out = h.mkUser();
  const org = h.mkOrg(admin, a, b); h.mkOrg(out);
  return { h, r2, admin, a, b, out, org };
};
const bodyOf = (org, over = {}) => ({ orgId: org.id, practiceDate: DAY, originalName: 'IMG_1.HEIC', takenAt: 5000, width: 40, height: 30, sizeBytes: 900, thumbBytes: 90, ...over });
const put = (r2, upload, full = 900, thumb = 90) => { r2.objects.set(new URL(upload.url).pathname, full); r2.objects.set(new URL(upload.thumbUrl).pathname, thumb); };
const add = async ({ h, r2, org }, u, over = {}) => {
  const c = await (await h.call('POST', '/api/photos', u.tok, bodyOf(org, over))).json();
  put(r2, c.upload);
  const r = await h.call('POST', `/api/photos/${c.photo.id}/complete`, u.tok);
  assert.equal(r.status, 200);
  return (await r.json()).photo;
};
const list = async (h, org, u) => (await h.call('GET', `/api/orgs/${org.id}/practice/${DAY}/photos`, u.tok)).json();
const settle = async (fn) => { for (let i = 0; i < 100; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 5)); } assert.fail('settle'); };

test('登録 → PUT → 確定で一覧に出る。撮った時刻の順。URL は JPEG として返る', { skip }, async () => {
  const s = await setup(); const { h, r2, a, b, org } = s;
  try {
    const c = await (await h.call('POST', '/api/photos', a.tok, bodyOf(org))).json();
    assert.equal(c.photo.status, 'uploading'); assert.equal(c.photo.url, null);
    assert.deepEqual(await list(h, org, b), [], '送りかけは出ない');
    const done = () => h.call('POST', `/api/photos/${c.photo.id}/complete`, a.tok);
    assert.equal((await done()).status, 409, 'まだ何も載っていない');
    put(r2, c.upload, 901);
    assert.equal((await done()).status, 409, '大きさが違う');
    put(r2, c.upload);
    assert.equal((await h.call('POST', `/api/photos/${c.photo.id}/complete`, b.tok)).status, 404, '本人だけ');
    assert.equal((await done()).status, 200);
    assert.equal((await done()).status, 200, '再送は成功扱い');
    await add(s, b, { originalName: 'IMG_0.JPG', takenAt: 4000 });
    const l = await list(h, org, b);
    assert.deepEqual(l.map((p) => p.takenAt), [4000, 5000]);
    assert.equal(new URL(l[0].url).searchParams.get('response-content-type'), 'image/jpeg');
    assert.deepEqual(l.map((p) => [p.mine, p.canDelete]), [[true, true], [false, false]]);
    assert.equal(JSON.stringify(l).includes(a.user.id), false, 'だれが上げたかの ID は出さない');
    assert.ok((await (await h.call('GET', `/api/photos/${c.photo.id}`, b.tok)).json()).photo.url);
  } finally { await h.close(); }
});

test('同じ写真の再登録: 送りかけなら同じ id で送り直し、送り終えていれば upload は null', { skip }, async () => {
  const s = await setup(); const { h, r2, a, org } = s;
  try {
    const one = await (await h.call('POST', '/api/photos', a.tok, bodyOf(org))).json();
    const two = await (await h.call('POST', '/api/photos', a.tok, bodyOf(org, { sizeBytes: 800 }))).json();
    assert.equal(two.photo.id, one.photo.id); assert.equal(two.photo.sizeBytes, 800);
    put(r2, two.upload, 800);
    assert.equal((await h.call('POST', `/api/photos/${one.photo.id}/complete`, a.tok)).status, 200);
    const three = await (await h.call('POST', '/api/photos', a.tok, bodyOf(org))).json();
    assert.equal(three.photo.id, one.photo.id); assert.equal(three.upload, null); assert.equal(three.photo.sizeBytes, 800);
  } finally { await h.close(); }
});

test('送り直し(restart): 本人だけ。大きさを替えて新しい URL を返し、送り終えていれば 409', { skip }, async () => {
  const s = await setup(); const { h, r2, a, b, org } = s;
  try {
    const one = await (await h.call('POST', '/api/photos', a.tok, bodyOf(org))).json();
    const again = (u, over = {}) => h.call('POST', `/api/photos/${one.photo.id}/restart`, u.tok, { width: 40, height: 30, sizeBytes: 700, thumbBytes: 70, ...over });
    assert.equal((await again(b)).status, 404);
    assert.equal((await again(a, { sizeBytes: 0 })).status, 422);
    const two = await (await again(a)).json();
    assert.equal(two.photo.id, one.photo.id); assert.equal(two.photo.sizeBytes, 700);
    put(r2, two.upload, 700, 70);
    assert.equal((await h.call('POST', `/api/photos/${one.photo.id}/complete`, a.tok)).status, 200);
    const r = await again(a);
    assert.equal(r.status, 409); assert.equal((await r.json()).error.code, 'not_uploading');
  } finally { await h.close(); }
});

test('権限: 未ログイン 401、組織の外 404、入力の誤り 422、保存先なし 503', { skip }, async () => {
  const s = await setup(); const { h, a, out, org } = s;
  try {
    const p = await add(s, a);
    assert.equal((await h.call('POST', '/api/photos', null, bodyOf(org))).status, 401);
    assert.equal((await h.call('POST', '/api/photos', out.tok, bodyOf(org))).status, 404);
    for (const [m, path] of [['GET', `/api/orgs/${org.id}/practice/${DAY}/photos`], ['GET', `/api/photos/${p.id}`], ['DELETE', `/api/photos/${p.id}`]]) {
      assert.equal((await h.call(m, path, null)).status, 401);
      assert.equal((await h.call(m, path, out.tok)).status, 404);
    }
    for (const bad of [{ practiceDate: '10/26' }, { takenAt: 0 }, { sizeBytes: 0 }, { sizeBytes: 61 * 1024 * 1024 }, { thumbBytes: 2 * 1024 * 1024 }, { width: 1.5 }, { originalName: '' }]) {
      assert.equal((await h.call('POST', '/api/photos', a.tok, bodyOf(org, bad))).status, 422, JSON.stringify(bad));
    }
  } finally { await h.close(); }
  const n = await setup({ r2: null });
  try { assert.equal((await n.h.call('POST', '/api/photos', n.a.tok, bodyOf(n.org))).status, 503); } finally { await n.h.close(); }
});

test('削除: 本人と管理者だけ。R2 の 2 つとも消え、失敗は残って次の削除で消える', { skip }, async () => {
  const s = await setup(); const { h, r2, admin, a, b, org } = s;
  const err = console.error; console.error = () => {};
  try {
    const p = await add(s, a); const p2 = await add(s, a, { originalName: 'IMG_2.HEIC' });
    assert.equal((await h.call('DELETE', `/api/photos/${p.id}`, b.tok)).status, 403);
    r2.fail = true;
    assert.equal((await h.call('DELETE', `/api/photos/${p.id}`, a.tok)).status, 200);
    assert.deepEqual((await list(h, org, a)).map((x) => x.id), [p2.id]);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.photos.listPurges().length, 1); assert.equal(r2.objects.size, 4);
    r2.fail = false;
    assert.equal((await h.call('DELETE', `/api/photos/${p2.id}`, admin.tok)).status, 200);
    await settle(() => h.photos.listPurges().length === 0);
    assert.equal(r2.objects.size, 0);
    assert.equal((await h.call('DELETE', `/api/photos/${p2.id}`, a.tok)).status, 404);
  } finally { console.error = err; await h.close(); }
});

test('1 日たった送りかけは片付ける', { skip }, async () => {
  const s = await setup(); const { h, a, org } = s;
  try {
    const old = await (await h.call('POST', '/api/photos', a.tok, bodyOf(org))).json();
    h.db.prepare('UPDATE photos SET created_at = created_at - 90000000').run();
    const p = await add(s, a, { originalName: 'x.jpg' });
    await h.call('DELETE', `/api/photos/${p.id}`, a.tok);
    await settle(() => !h.photos.get(old.photo.id) && h.photos.listPurges().length === 0);
  } finally { await h.close(); }
});

test('通報とブロック: 部員は写真を通報でき、ブロックするとその人の写真が見えなくなる', { skip }, async () => {
  const s = await setup(); const { h, a, b, out, org } = s;
  try {
    const p = await add(s, a);
    const target = { targetType: 'photo', targetId: p.id };
    assert.equal((await h.call('POST', '/api/reports', out.tok, { ...target, reason: 'x' })).status, 404);
    assert.equal((await h.call('POST', '/api/reports', b.tok, { ...target, reason: 'x' })).status, 201);
    assert.equal((await h.call('POST', '/api/blocks', out.tok, target)).status, 404);
    const r = await h.call('POST', '/api/blocks', b.tok, target);
    assert.equal(r.status, 201); assert.equal((await r.json()).block.displayName, a.user.name);
    assert.deepEqual(await list(h, org, b), []);
    assert.equal((await h.call('GET', `/api/photos/${p.id}`, b.tok)).status, 404);
    assert.equal((await list(h, org, a)).length, 1);
  } finally { await h.close(); }
});

test('退会: 送り終えた写真は残って投稿者が外れ、送りかけは消える', { skip }, async () => {
  const s = await setup(); const { h, a, org } = s;
  try {
    const p = await add(s, a);
    const up = await (await h.call('POST', '/api/photos', a.tok, bodyOf(org, { originalName: 'up.jpg' }))).json();
    h.photos.releaseUploader(a.user.id, 1);
    assert.equal(h.photos.get(p.id).uploaderUserId, `deleted-${p.id}`);
    assert.equal(h.photos.get(up.photo.id), null);
    assert.deepEqual(h.photos.listPurges().map((x) => x.photoId), [up.photo.id]);
  } finally { await h.close(); }
});

test('024 は、ある通報を 1 件も変えない', { skip }, async () => {
  const { openDb } = await import('../server/db/connection.js');
  const { migrate, loadMigrations } = await import('../server/db/migrate.js');
  const db = openDb(':memory:');
  const all = loadMigrations(fileURLToPath(new URL('../server/db/migrations/', import.meta.url)));
  migrate(db, all.filter((m) => m.version < 24), 1);
  const ins = db.prepare('INSERT INTO reports (id, target_type, target_id, reporter_user_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  ins.run('r2', 'video', 'v', null, '理由', 2); ins.run('r1', 'race', 'x', 'u', 'y', 1);
  const rows = () => db.prepare('SELECT rowid, * FROM reports ORDER BY rowid').all().map((r) => ({ ...r }));
  const before = rows();
  migrate(db, all.filter((m) => m.version <= 24), 2);
  assert.deepEqual(rows(), before);
  ins.run('r3', 'photo', 'p', 'u', 'z', 3);
  assert.throws(() => ins.run('r4', 'nope', 'p', 'u', 'z', 3));
});

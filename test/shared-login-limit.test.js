// test/shared-login-limit.test.js
// 共有ログイン(POST /api/login・/api/unlock)の失敗の回数制限。ファイル版・合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createApi } from '../server/api.js';
import { SHARED_LOGIN_LIMIT } from '../server/routes/compat.js';

const TOKEN = 'dummy-write';
const VIEW_USER = 'dummy-user';
const VIEW_PASSWORD = '12345678';
const LIMITED = '試行回数が多すぎます。しばらくしてからやり直してください';

async function start({ viewUser = VIEW_USER } = {}) {
  const clock = { t: 1_700_000_000_000 };
  const api = createApi({
    dataDir: '/nonexistent', repo: {}, token: TOKEN, viewUser, viewPassword: VIEW_PASSWORD,
    authOptions: { now: () => clock.t },
  });
  const server = createServer(async (req, res) => { if (await api(req, res)) return; res.writeHead(404).end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body, ip) => {
    const r = await fetch(base + path, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(ip ? { 'fly-client-ip': ip } : {}) }, body: JSON.stringify(body),
    });
    return { status: r.status, json: await r.json(), headers: r.headers };
  };
  const login = (password, ip, user = VIEW_USER) => post('/api/login', { user, password }, ip);
  const unlock = (password, ip) => post('/api/unlock', { password }, ip);
  const close = () => new Promise((r) => server.close(r));
  return { clock, post, login, unlock, close };
}
const count = (rs, status) => rs.filter((r) => r.status === status).length;

test('login: 失敗が上限に達すると 429(正しいパスワードでも)。IP ごとで、時間が過ぎれば戻る', async () => {
  const h = await start();
  try {
    assert.equal(SHARED_LOGIN_LIMIT.max, 20);
    assert.equal(SHARED_LOGIN_LIMIT.windowMs, 15 * 60 * 1000);
    for (let i = 0; i < 20; i++) assert.equal((await h.login('wrong', '192.0.2.1')).status, 401, `${i}`);
    const r = await h.login(VIEW_PASSWORD, '192.0.2.1');
    assert.equal(r.status, 429);
    assert.deepEqual(r.json, { error: LIMITED });
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
    assert.equal(r.headers.get('set-cookie'), null);
    assert.equal((await h.login(VIEW_PASSWORD, '192.0.2.2')).status, 200); // ほかの IP は別
    h.clock.t += SHARED_LOGIN_LIMIT.windowMs + 1000;
    assert.equal((await h.login(VIEW_PASSWORD, '192.0.2.1')).status, 200);
  } finally { await h.close(); }
});

test('login と unlock の失敗は別々に数える', async () => {
  const h = await start();
  try {
    for (let i = 0; i < 20; i++) await h.login('wrong', '192.0.2.1');
    assert.equal((await h.login('wrong', '192.0.2.1')).status, 429);
    assert.equal((await h.unlock(TOKEN, '192.0.2.1')).status, 200);
    for (let i = 0; i < 20; i++) assert.equal((await h.unlock('wrong', '192.0.2.3')).status, 401, `${i}`);
    const r = await h.unlock(TOKEN, '192.0.2.3');
    assert.equal(r.status, 429);
    assert.deepEqual(r.json, { error: LIMITED });
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
    assert.equal((await h.login(VIEW_PASSWORD, '192.0.2.3')).status, 200);
  } finally { await h.close(); }
});

test('成功は数えず、成功しても失敗の記録は消えない', async () => {
  const h = await start();
  try {
    for (let i = 0; i < 19; i++) await h.login('wrong', '192.0.2.1');
    for (let i = 0; i < 5; i++) assert.equal((await h.login(VIEW_PASSWORD, '192.0.2.1')).status, 200);
    assert.equal((await h.login('wrong', '192.0.2.1')).status, 401); // 20 件目
    assert.equal((await h.login(VIEW_PASSWORD, '192.0.2.1')).status, 429);
  } finally { await h.close(); }
});

test('同時に送っても、401 は上限の件数までで残りは 429', async () => {
  const h = await start();
  try {
    for (const send of [h.login, h.unlock]) {
      const rs = await Promise.all(Array.from({ length: 40 }, () => send('wrong', '192.0.2.1')));
      assert.equal(count(rs, 401), 20);
      assert.equal(count(rs, 429), 20);
    }
  } finally { await h.close(); }
});

test('user・password・token は両方が文字列として一致したときだけ通る', async () => {
  const h = await start();
  try {
    assert.equal((await h.login(VIEW_PASSWORD, undefined, 'wrong-user')).status, 401);
    assert.equal((await h.login('wrong')).status, 401);
    assert.equal((await h.login(Number(VIEW_PASSWORD))).status, 401);
    assert.equal((await h.login([VIEW_PASSWORD])).status, 401);
    assert.equal((await h.post('/api/login', {})).status, 401);
    assert.equal((await h.unlock([TOKEN])).status, 401);
    assert.equal((await h.post('/api/unlock', {})).status, 401);
    const ok = await h.login(VIEW_PASSWORD);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('set-cookie'), /^sailviz_view=/);
  } finally { await h.close(); }
});

test('メール形のユーザー名の失敗は数えない(共有ユーザー名がメール形でないとき)', async () => {
  const h = await start();
  try {
    for (let i = 0; i < 25; i++) {
      const r = await h.login('wrong', '192.0.2.1', 'member@example.test');
      assert.equal(r.status, 401, `${i}`);
      assert.deepEqual(r.json, { error: 'ユーザー名またはパスワードが違います' });
    }
    assert.equal((await h.login(VIEW_PASSWORD, '192.0.2.1')).status, 200);
    // 上限に達した IP でも、メール形には上限の判定をかけない。
    for (let i = 0; i < 20; i++) await h.login('wrong', '192.0.2.1');
    assert.equal((await h.login('wrong', '192.0.2.1')).status, 429);
    assert.equal((await h.login('wrong', '192.0.2.1', 'member@example.test')).status, 401);
  } finally { await h.close(); }
});

test('共有ユーザー名がメール形なら、メール形の失敗も数える', async () => {
  const h = await start({ viewUser: 'shared@example.test' });
  try {
    for (let i = 0; i < 20; i++) assert.equal((await h.login('wrong', '192.0.2.1', 'member@example.test')).status, 401, `${i}`);
    assert.equal((await h.login(VIEW_PASSWORD, '192.0.2.1', 'shared@example.test')).status, 429);
    assert.equal((await h.login(VIEW_PASSWORD, '192.0.2.2', 'shared@example.test')).status, 200);
  } finally { await h.close(); }
});

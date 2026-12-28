// test/server-viewgate.test.js
// 閲覧ログインゲートの結合テスト。viewUser/viewPassword を設定した時のみ
// GET データ系が保護され、ログイン後の Cookie で閲覧できることを確認する。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApi } from '../server/api.js';

let server, base, dataDir;
const TOKEN = 's3cret';
const VIEW_USER = 'dummy-user';
const VIEW_PASSWORD = 'dummy-pass';

before(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'sailviz-viewgate-'));
  const api = createApi({ dataDir, token: TOKEN, viewUser: VIEW_USER, viewPassword: VIEW_PASSWORD });
  server = createServer(async (req, res) => {
    if (await api(req, res)) return;
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await rm(dataDir, { recursive: true, force: true });
});

test('session reports gate on and logged out initially', async () => {
  const s = await (await fetch(`${base}/api/session`)).json();
  assert.equal(s.gate, true);
  assert.equal(s.loggedIn, false);
});

// 未ログインでも読める応答なので、共有ログインのユーザー名もパスワードも返さない。
test('session exposes neither the shared username nor the password', async () => {
  const text = await (await fetch(`${base}/api/session`)).text();
  const s = JSON.parse(text);
  assert.equal('users' in s, false);
  assert.equal('password' in s, false);
  assert.ok(!text.includes(VIEW_USER) && !text.includes(VIEW_PASSWORD));
});

// ファイル版にはアカウントが無いので、sailviz_session Cookie だけではログイン済みにならない。
test('session stays logged out with only a sailviz_session cookie (file store)', async () => {
  const s = await (await fetch(`${base}/api/session`, { headers: { cookie: 'sailviz_session=dummy-session-token' } })).json();
  assert.equal(s.loggedIn, false);
});

test('GET data is blocked without login', async () => {
  assert.equal((await fetch(`${base}/api/projects`)).status, 401);
  assert.equal((await fetch(`${base}/api/summaries`)).status, 401);
});

test('login rejects wrong credentials', async () => {
  const r = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user: VIEW_USER, password: 'wrong' }),
  });
  assert.equal(r.status, 401);
});

test('login sets cookie and unlocks viewing', async () => {
  const login = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user: VIEW_USER, password: VIEW_PASSWORD }),
  });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  assert.match(cookie, /sailviz_view=/);

  const projects = await fetch(`${base}/api/projects`, { headers: { cookie } });
  assert.equal(projects.status, 200);

  const session = await (await fetch(`${base}/api/session`, { headers: { cookie } })).json();
  assert.equal(session.loggedIn, true);
});

test('edit-mode write token also grants viewing', async () => {
  const projects = await fetch(`${base}/api/projects`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(projects.status, 200);
});

// 書き込みは閲覧ログインで許可する(編集モード廃止)。未ログインは拒否。
test('write is blocked without login', async () => {
  const r = await fetch(`${base}/api/overlays/progress`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ r1: { issueStage: 2 } }),
  });
  assert.equal(r.status, 401);
});

test('login cookie grants write access', async () => {
  const login = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user: VIEW_USER, password: VIEW_PASSWORD }),
  });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  const put = await fetch(`${base}/api/overlays/progress`, {
    method: 'PUT', headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ r1: { issueStage: 2 } }),
  });
  assert.equal(put.status, 200);
});

test('edit-mode write token still grants write access', async () => {
  const put = await fetch(`${base}/api/overlays/roadmap`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({}),
  });
  assert.equal(put.status, 200);
});

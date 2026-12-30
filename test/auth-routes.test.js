// test/auth-routes.test.js
// アカウント API(設計書 v2 §10.2)の結合テスト。DB(:memory:)・スタブのメール・合成データ。Node 24 が要る。
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApi } from '../server/api.js';
import { createStubMailer } from '../server/mail.js';
import { hashPassword } from '../server/domain/password.js';
import { hashToken } from '../server/domain/tokens.js';
import { LIMITS } from '../server/routes/auth.js';

const [major] = process.versions.node.split('.').map(Number);
const skip = major >= 24 ? undefined : 'node:sqlite が要る(Node >=24)';
const MIG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'db', 'migrations');
const FAST = { N: 1024, r: 8, p: 3, keyLen: 32, saltLen: 16 };
const BASE_URL = 'https://app.example.test';
const DAY = 24 * 60 * 60 * 1000;

let server, base, db, accounts, mailer, clock;
let openDb, migrate, loadMigrations, createAccountsRepo;
if (!skip) {
  ({ openDb } = await import('../server/db/connection.js'));
  ({ migrate, loadMigrations } = await import('../server/db/migrate.js'));
  ({ createAccountsRepo } = await import('../server/repos/accountsRepo.js'));
}

// テストごとに DB・メール・時計・回数制限を作り直す(サーバは1つのハンドラを差し替えて使う)。
let handler;
before(async () => {
  if (skip) return;
  server = createServer(async (req, res) => { if (await handler(req, res)) return; res.writeHead(404).end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (skip) return;
  await new Promise((r) => server.close(r));
});
beforeEach(() => {
  if (skip) return;
  db = openDb(':memory:');
  migrate(db, loadMigrations(MIG_DIR), 1000);
  accounts = createAccountsRepo({ db });
  mailer = createStubMailer();
  clock = { t: 1_700_000_000_000 };
  handler = createApi({
    dataDir: '/nonexistent', repo: { }, token: 'shared-write', accounts, mailer, baseUrl: BASE_URL,
    authOptions: { now: () => clock.t, hashParams: FAST, logger: () => {} },
  });
});

async function call(method, path, body, { token, cookie } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* 本文なし */ }
  return { status: r.status, json, headers: r.headers, text };
}
const REG = { email: 'taro@example.test', password: 'pass-word-1', name: 'テスト太郎', affiliationText: 'テスト部', agreedAt: 1_699_999_000_000 };
const register = (over = {}) => call('POST', '/api/auth/register', { ...REG, ...over });
const tokenFrom = (url) => new URL(url).searchParams.get('token');

test('register: 200 で token・user を返し、Cookie(HttpOnly・Lax)を出し、確認メールは Web の URL', { skip }, async () => {
  const r = await register();
  assert.equal(r.status, 200);
  assert.ok(r.json.token.length >= 43);
  assert.equal(r.json.user.email, 'taro@example.test');
  assert.equal(r.json.user.emailVerified, false);
  assert.ok(!('password_hash' in r.json.user) && !JSON.stringify(r.json).includes('scrypt$'));
  const ck = r.headers.get('set-cookie');
  assert.match(ck, /^sailviz_session=/);
  assert.match(ck, /HttpOnly/); assert.match(ck, /SameSite=Lax/); assert.match(ck, /Path=\//);
  assert.ok(ck.includes(r.json.token));
  const mail = mailer.last('verify');
  assert.equal(mail.to, 'taro@example.test');
  assert.ok(mail.url.startsWith(`${BASE_URL}/verify-email?token=`));
  // DB にはパスワードもトークンも平文で入らない
  const row = accounts.getUserByEmail('taro@example.test');
  assert.ok(row.password_hash.startsWith('scrypt$'));
  assert.equal(row.agreed_at, REG.agreedAt);
  assert.ok(accounts.getEmailTokenByHash(hashToken(tokenFrom(mail.url))));
});

test('register: 重複メール(大文字小文字違い含む)は 409、不正入力は 422', { skip }, async () => {
  assert.equal((await register()).status, 200);
  const dup = await register({ email: 'TARO@example.test' });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.error.code, 'email_taken');
  for (const bad of [{ email: 'x' }, { password: 'short' }, { name: '' }, { affiliationText: '' }, { agreedAt: null }]) {
    const r = await register({ email: 'new@example.test', ...bad });
    assert.equal(r.status, 422, JSON.stringify(bad));
    assert.equal(r.json.error.code, 'invalid_input');
  }
  const broken = await fetch(`${base}/api/auth/register`, { method: 'POST', body: '{bad' });
  assert.equal(broken.status, 422);
});

test('register: メール送信が失敗しても登録は成功する(再送できる)', { skip }, async () => {
  mailer.send = async () => { throw new Error('smtp down'); };
  const r = await register();
  assert.equal(r.status, 200);
});

test('verify-email: 確認 → /api/me の emailVerified が true。二重使用・期限切れ・未知は 422', { skip }, async () => {
  const reg = await register();
  const t = tokenFrom(mailer.last('verify').url);
  assert.equal((await call('GET', '/api/me', undefined, { token: reg.json.token })).json.emailVerified, false);
  assert.equal((await call('POST', '/api/auth/verify-email', { verifyToken: t })).status, 200); // 認証不要
  const me = await call('GET', '/api/me', undefined, { token: reg.json.token });
  assert.equal(me.json.emailVerified, true);
  assert.equal(me.json.user.emailVerified, true);
  const again = await call('POST', '/api/auth/verify-email', { verifyToken: t });
  assert.equal(again.status, 422); assert.equal(again.json.error.code, 'invalid_token');
  assert.equal((await call('POST', '/api/auth/verify-email', { verifyToken: 'nope' })).status, 422);
  assert.equal((await call('POST', '/api/auth/verify-email', {})).status, 422);
  // 期限切れ(3 日)
  await call('POST', '/api/auth/verify-email/resend', {}, { token: reg.json.token }); // 確認済みなので送られない
  const u2 = await register({ email: 'b@example.test' });
  const t2 = tokenFrom(mailer.last('verify').url);
  clock.t += 3 * DAY + 1;
  assert.equal((await call('POST', '/api/auth/verify-email', { verifyToken: t2 })).status, 422);
  assert.equal(accounts.getUser(u2.json.user.id).email_verified_at, null);
});

test('verify-email: 削除済みユーザーのリンクは無効', { skip }, async () => {
  const reg = await register();
  const t = tokenFrom(mailer.last('verify').url);
  const del = await call('DELETE', '/api/me', { password: REG.password }, { token: reg.json.token });
  assert.equal(del.status, 200);
  assert.equal((await call('POST', '/api/auth/verify-email', { verifyToken: t })).status, 422);
});

test('verify-email: 名簿照合が例外で失敗したら、確認済みもトークン使用も巻き戻り、直った後に同じリンクで確認できる', { skip }, async () => {
  const reg = await register();
  const t = tokenFrom(mailer.last('verify').url);
  const orig = accounts.findRosterRowsByEmail;
  try {
    // 確認済みの記録の後、名簿照合の段で失敗させる
    accounts.findRosterRowsByEmail = () => { throw new Error('boom'); };
    const bad = await call('POST', '/api/auth/verify-email', { verifyToken: t });
    assert.equal(bad.status, 500);
  } finally { accounts.findRosterRowsByEmail = orig; }
  assert.equal(accounts.getUser(reg.json.user.id).email_verified_at, null);
  assert.equal(accounts.getEmailTokenByHash(hashToken(t)).used_at, null);
  assert.equal((await call('POST', '/api/auth/verify-email', { verifyToken: t })).status, 200);
  assert.notEqual(accounts.getUser(reg.json.user.id).email_verified_at, null);
});

test('verify-email(メール変更): 名簿照合が例外なら 500・トークン未使用のまま、直った後に同じリンクで 200', { skip }, async () => {
  const reg = await register();
  const change = await call('PATCH', '/api/me', { email: 'taro2@example.test', password: REG.password }, { token: reg.json.token });
  assert.equal(change.status, 200);
  const t = tokenFrom(mailer.last('verify').url); // 新アドレス宛ての change リンク
  const orig = accounts.findRosterRowsByEmail;
  try {
    accounts.findRosterRowsByEmail = () => { throw new Error('boom'); };
    assert.equal((await call('POST', '/api/auth/verify-email', { verifyToken: t })).status, 500);
  } finally { accounts.findRosterRowsByEmail = orig; }
  assert.equal(accounts.getUser(reg.json.user.id).email_verified_at, null);
  assert.equal(accounts.getEmailTokenByHash(hashToken(t)).used_at, null);
  assert.equal((await call('POST', '/api/auth/verify-email', { verifyToken: t })).status, 200);
  assert.notEqual(accounts.getUser(reg.json.user.id).email_verified_at, null);
});

test('resend: 要ログイン。未確認なら新しいリンクを送り、確認済みなら送らない。回数制限あり', { skip }, async () => {
  assert.equal((await call('POST', '/api/auth/verify-email/resend', {})).status, 401);
  const reg = await register();
  const before = mailer.sent.length;
  const r = await call('POST', '/api/auth/verify-email/resend', {}, { token: reg.json.token });
  assert.deepEqual(r.json, { ok: true });
  assert.equal(mailer.sent.length, before + 1);
  assert.notEqual(mailer.sent.at(-1).url, mailer.sent.at(-2).url);
  await call('POST', '/api/auth/verify-email', { verifyToken: tokenFrom(mailer.last('verify').url) });
  const n = mailer.sent.length;
  await call('POST', '/api/auth/verify-email/resend', {}, { token: reg.json.token });
  assert.equal(mailer.sent.length, n); // 確認済みは送らない
  // 回数制限(本人ごと)
  const u = await register({ email: 'c@example.test' });
  let last;
  for (let i = 0; i < LIMITS.resend.max + 1; i++) last = await call('POST', '/api/auth/verify-email/resend', {}, { token: u.json.token });
  assert.equal(last.status, 429);
});

test('login: 成功で token・user・Cookie。誤パスワード・未登録・削除済みは同じ 401', { skip }, async () => {
  await register();
  const ok = await call('POST', '/api/auth/login', { email: 'TARO@example.test', password: REG.password });
  assert.equal(ok.status, 200);
  assert.ok(ok.json.token); assert.equal(ok.json.user.name, 'テスト太郎');
  assert.match(ok.headers.get('set-cookie'), /^sailviz_session=/);
  const bad = await call('POST', '/api/auth/login', { email: REG.email, password: 'wrong-pass-1' });
  const none = await call('POST', '/api/auth/login', { email: 'nobody@example.test', password: 'wrong-pass-1' });
  assert.equal(bad.status, 401); assert.equal(none.status, 401);
  assert.deepEqual(bad.json, none.json); // 登録の有無を漏らさない
  assert.equal((await call('POST', '/api/auth/login', {})).status, 401);
  assert.equal((await call('POST', '/api/auth/login', { email: REG.email, password: { $ne: 1 } })).status, 401);
  // 削除済み
  await call('DELETE', '/api/me', { password: REG.password }, { token: ok.json.token });
  assert.equal((await call('POST', '/api/auth/login', { email: REG.email, password: REG.password })).status, 401);
});

test('login: 未確認でも使える(§4.2)。古いパラメータのハッシュはログインで保存し直す', { skip }, async () => {
  const old = { N: 512, r: 8, p: 1, keyLen: 32, saltLen: 16 };
  const u = accounts.createUser({ email: 'old@example.test', name: 'x', passwordHash: await hashPassword('pass-word-1', old) });
  const r = await call('POST', '/api/auth/login', { email: 'old@example.test', password: 'pass-word-1' });
  assert.equal(r.status, 200);
  assert.match(accounts.getUser(u.id).password_hash, /^scrypt\$1024\$8\$3\$/); // p=1 → p=3 に保存し直される(S2.2-P3)
  assert.equal((await call('POST', '/api/auth/login', { email: 'old@example.test', password: 'pass-word-1' })).status, 200);
});

test('login: N・r が現行と同じで p だけ違う旧ハッシュ(p=1)もログインで p=3 に保存し直す(S2.2-P4)', { skip }, async () => {
  const old = { N: 1024, r: 8, p: 1, keyLen: 32, saltLen: 16 }; // FAST と p だけ違う
  const u = accounts.createUser({ email: 'oldp@example.test', name: 'x', passwordHash: await hashPassword('pass-word-1', old) });
  assert.match(accounts.getUser(u.id).password_hash, /^scrypt\$1024\$8\$1\$/);
  const r = await call('POST', '/api/auth/login', { email: 'oldp@example.test', password: 'pass-word-1' });
  assert.equal(r.status, 200);
  assert.match(accounts.getUser(u.id).password_hash, /^scrypt\$1024\$8\$3\$/);
  assert.equal((await call('POST', '/api/auth/login', { email: 'oldp@example.test', password: 'pass-word-1' })).status, 200);
});

test('GET /api/me・login: name 未設定のユーザーは「ユーザー」+ID由来4文字、defaultVisibility は private(S2.3-P9)。DB は変えない', { skip }, async () => {
  const u = accounts.createUser({ email: 'noname@example.test', name: null, passwordHash: await hashPassword('pass-word-1', FAST) });
  const login = await call('POST', '/api/auth/login', { email: 'noname@example.test', password: 'pass-word-1' });
  assert.match(login.json.user.name, /^ユーザー[0-9a-f]{4}$/);
  const me = await call('GET', '/api/me', undefined, { token: login.json.token });
  assert.equal(me.json.user.name, login.json.user.name);
  assert.equal(me.json.user.defaultVisibility, 'private');
  assert.ok(!me.json.user.name.includes('noname'));
  assert.equal(accounts.getUser(u.id).name, null);
  assert.equal(accounts.getUser(u.id).default_visibility, null);
});

test('login: 不在・パスワード未設定のユーザーは、ダミーと同じ文字列でも通らず同じ 401', { skip }, async () => {
  // ダミーのハッシュで照合する実装(時間をそろえる)の副作用で通ってしまわないことの確認。
  // 時間そのものの測定は不安定なのでテストしない(実装はコメントとレビューで担保)。
  accounts.createUser({ email: 'nopw@example.test', name: 'x', passwordHash: null });
  const r = await call('POST', '/api/auth/login', { email: 'nopw@example.test', password: 'dummy-password-for-timing' });
  assert.equal(r.status, 401); // ダミーと同じ文字列でも通らない
  const r2 = await call('POST', '/api/auth/login', { email: 'ghost@example.test', password: 'dummy-password-for-timing' });
  assert.equal(r2.status, 401);
});

test('login: 回数制限(同じメールの失敗 5 回で 429・Retry-After)。窓が過ぎれば再開、成功でリセット', { skip }, async () => {
  await register();
  for (let i = 0; i < LIMITS.loginEmail.max; i++) {
    assert.equal((await call('POST', '/api/auth/login', { email: REG.email, password: 'wrong-pass-1' })).status, 401);
  }
  const blocked = await call('POST', '/api/auth/login', { email: REG.email, password: REG.password }); // 正しくても止める
  assert.equal(blocked.status, 429);
  assert.equal(blocked.json.error.code, 'rate_limited');
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  clock.t += LIMITS.loginEmail.windowMs + 1;
  assert.equal((await call('POST', '/api/auth/login', { email: REG.email, password: REG.password })).status, 200);
  // 成功したら失敗カウントは消える
  for (let i = 0; i < LIMITS.loginEmail.max - 1; i++) await call('POST', '/api/auth/login', { email: REG.email, password: 'wrong-pass-1' });
  assert.equal((await call('POST', '/api/auth/login', { email: REG.email, password: REG.password })).status, 200);
  for (let i = 0; i < LIMITS.loginEmail.max - 1; i++) await call('POST', '/api/auth/login', { email: REG.email, password: 'wrong-pass-1' });
  assert.equal((await call('POST', '/api/auth/login', { email: REG.email, password: REG.password })).status, 200);
});

test('login: 未登録メールへの失敗も数える(ロックの有無で登録を漏らさない)', { skip }, async () => {
  for (let i = 0; i < LIMITS.loginEmail.max; i++) await call('POST', '/api/auth/login', { email: 'ghost@example.test', password: 'wrong-pass-1' });
  assert.equal((await call('POST', '/api/auth/login', { email: 'ghost@example.test', password: 'wrong-pass-1' })).status, 429);
});

test('logout: このトークンだけ失効し Cookie を消す。未ログインは 401', { skip }, async () => {
  assert.equal((await call('POST', '/api/auth/logout', {})).status, 401);
  const reg = await register();
  const second = await call('POST', '/api/auth/login', { email: REG.email, password: REG.password });
  const out = await call('POST', '/api/auth/logout', {}, { token: reg.json.token });
  assert.deepEqual(out.json, { ok: true });
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await call('GET', '/api/me', undefined, { token: reg.json.token })).status, 401);
  assert.equal((await call('GET', '/api/me', undefined, { token: second.json.token })).status, 200); // 他の端末は残る
});

test('Cookie sailviz_session でも認証でき、旧共有の書込トークンでは /api/me に入れない', { skip }, async () => {
  const reg = await register();
  assert.equal((await call('GET', '/api/me', undefined, { cookie: `sailviz_session=${reg.json.token}` })).status, 200);
  assert.equal((await call('GET', '/api/me', undefined, { cookie: `sailviz_token=${reg.json.token}` })).status, 401);
  assert.equal((await call('GET', '/api/me', undefined, { token: 'shared-write' })).status, 401);
  assert.equal((await call('GET', '/api/me')).status, 401);
});

test('password-reset/request: 登録の有無で応答が同じ。未確認でも登録済みなら送り、不在・退会済みには送らない', { skip }, async () => {
  await register();
  const sentBefore = mailer.sent.length;
  const unverified = await call('POST', '/api/auth/password-reset/request', { email: REG.email });
  const ghost = await call('POST', '/api/auth/password-reset/request', { email: 'ghost@example.test' });
  assert.deepEqual(unverified.json, { ok: true }); assert.deepEqual(ghost.json, { ok: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(mailer.sent.length, sentBefore + 1); // 未確認には送り、不在には送らない
  assert.equal(mailer.sent.at(-1).kind, 'reset'); assert.equal(mailer.sent.at(-1).to, REG.email);
  await call('POST', '/api/auth/verify-email', { verifyToken: tokenFrom(mailer.last('verify').url) });
  const known = await call('POST', '/api/auth/password-reset/request', { email: REG.email });
  assert.deepEqual(known.json, unverified.json);
  await new Promise((r) => setImmediate(r));
  const mail = mailer.last('reset');
  assert.ok(mail.url.startsWith(`${BASE_URL}/reset-password?token=`));
  assert.equal((await call('POST', '/api/auth/password-reset/request', {})).status, 200);
  accounts.markUserDeleted(accounts.getUserByEmail(REG.email).id, clock.t);
  const n = mailer.sent.length;
  assert.deepEqual((await call('POST', '/api/auth/password-reset/request', { email: REG.email })).json, { ok: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(mailer.sent.length, n); // 退会済みには送らない
});

test('password-reset: 未確認の人も再設定でき、確認済みになって名簿と紐付く', { skip }, async () => {
  const reg = await register();
  const org = accounts.createOrg({ name: 'テスト部' });
  accounts.replaceRoster(org.id, [{ name: REG.name, email: REG.email }], clock.t);
  await call('POST', '/api/auth/password-reset/request', { email: REG.email });
  await new Promise((r) => setImmediate(r));
  const t = tokenFrom(mailer.last('reset').url);
  assert.equal(accounts.getUser(reg.json.user.id).email_verified_at, null); // 申請しただけでは確認済みにしない
  assert.equal((await call('POST', '/api/auth/password-reset/confirm', { resetToken: t, newPassword: 'new-pass-word-2' })).status, 200);
  const login = await call('POST', '/api/auth/login', { email: REG.email, password: 'new-pass-word-2' });
  assert.equal(login.json.user.emailVerified, true);
  assert.ok(accounts.isMember(org.id, reg.json.user.id));
  assert.equal((await call('GET', '/api/me', undefined, { token: reg.json.token })).status, 401);
});

test('password-reset/confirm: 申請後にメールを変えたら、前のアドレス宛てのリンクは 422', { skip }, async () => {
  const reg = await register();
  await call('POST', '/api/auth/password-reset/request', { email: REG.email });
  await new Promise((r) => setImmediate(r));
  const t = tokenFrom(mailer.last('reset').url);
  assert.equal((await call('PATCH', '/api/me', { email: 'new@example.test', password: REG.password }, { token: reg.json.token })).status, 200);
  assert.equal((await call('POST', '/api/auth/password-reset/confirm', { resetToken: t, newPassword: 'new-pass-word-2' })).status, 422);
  assert.equal(accounts.getUser(reg.json.user.id).email_verified_at, null); // 新アドレスを確認済みにもしない
});

test('password-reset/confirm: 新パスワードで入れ、旧パスワードと全トークンは無効。再利用・期限切れ・弱いパスワード', { skip }, async () => {
  const reg = await register();
  await call('POST', '/api/auth/verify-email', { verifyToken: tokenFrom(mailer.last('verify').url) });
  await call('POST', '/api/auth/password-reset/request', { email: REG.email });
  await new Promise((r) => setImmediate(r));
  const t = tokenFrom(mailer.last('reset').url);
  // 弱いパスワードはトークンを消費しない
  assert.equal((await call('POST', '/api/auth/password-reset/confirm', { resetToken: t, newPassword: 'short' })).status, 422);
  const ok = await call('POST', '/api/auth/password-reset/confirm', { resetToken: t, newPassword: 'new-pass-word-2' });
  assert.deepEqual(ok.json, { ok: true });
  assert.equal((await call('GET', '/api/me', undefined, { token: reg.json.token })).status, 401); // §4.3 全失効
  assert.equal((await call('POST', '/api/auth/login', { email: REG.email, password: REG.password })).status, 401);
  assert.equal((await call('POST', '/api/auth/login', { email: REG.email, password: 'new-pass-word-2' })).status, 200);
  const reuse = await call('POST', '/api/auth/password-reset/confirm', { resetToken: t, newPassword: 'another-pass-3' });
  assert.equal(reuse.status, 422); assert.equal(reuse.json.error.code, 'invalid_token');
  // 期限切れ(1 時間)
  await call('POST', '/api/auth/password-reset/request', { email: REG.email });
  await new Promise((r) => setImmediate(r));
  const t2 = tokenFrom(mailer.last('reset').url);
  clock.t += 60 * 60 * 1000 + 1;
  assert.equal((await call('POST', '/api/auth/password-reset/confirm', { resetToken: t2, newPassword: 'another-pass-3' })).status, 422);
});

test('password-reset/confirm: 宛先の無い旧トークンは未確認なら無効。削除済みユーザーのトークンも無効', { skip }, async () => {
  const reg = await register();
  const u = accounts.getUser(reg.json.user.id);
  const { issueEmailToken } = await import('../server/accountAuth.js');
  const t = issueEmailToken(accounts, { userId: u.id, purpose: 'reset', now: clock.t }).token;
  assert.equal((await call('POST', '/api/auth/password-reset/confirm', { resetToken: t, newPassword: 'new-pass-word-2' })).status, 422); // 未確認
  accounts.markEmailVerified(u.id, clock.t);
  const t2 = issueEmailToken(accounts, { userId: u.id, purpose: 'reset', now: clock.t }).token;
  accounts.markUserDeleted(u.id, clock.t);
  assert.equal((await call('POST', '/api/auth/password-reset/confirm', { resetToken: t2, newPassword: 'new-pass-word-2' })).status, 422); // 削除済み
  // 'verify' 目的のトークンでは再設定できない
  const v = issueEmailToken(accounts, { userId: u.id, purpose: 'verify', now: clock.t }).token;
  assert.equal((await call('POST', '/api/auth/password-reset/confirm', { resetToken: v, newPassword: 'new-pass-word-2' })).status, 422);
});

test('password-reset/confirm: 更新が例外になってもトークンは未使用のまま。再試行は成功し、その後の再使用は 422', { skip }, async () => {
  const reg = await register();
  await call('POST', '/api/auth/verify-email', { verifyToken: tokenFrom(mailer.last('verify').url) });
  await call('POST', '/api/auth/password-reset/request', { email: REG.email });
  await new Promise((r) => setImmediate(r));
  const t = tokenFrom(mailer.last('reset').url);
  const orig = accounts.revokeAllAuthTokens;
  accounts.revokeAllAuthTokens = () => { throw new Error('boom'); };
  let status;
  try { status = (await call('POST', '/api/auth/password-reset/confirm', { resetToken: t, newPassword: 'new-pass-word-2' })).status; }
  finally { accounts.revokeAllAuthTokens = orig; }
  assert.equal(status, 500);
  // パスワードも変わっていない
  assert.equal((await call('POST', '/api/auth/login', { email: REG.email, password: REG.password })).status, 200);
  const retry = await call('POST', '/api/auth/password-reset/confirm', { resetToken: t, newPassword: 'new-pass-word-2' });
  assert.equal(retry.status, 200);
  const reuse = await call('POST', '/api/auth/password-reset/confirm', { resetToken: t, newPassword: 'another-pass-3' });
  assert.equal(reuse.status, 422); assert.equal(reuse.json.error.code, 'invalid_token');
});

// ハッシュ計算(scrypt)中に状態が変わる競合を再現する。armed の間だけ resolve されるまで待つ。
function useGatedHash() {
  const gate = { armed: false, entered: null, release: null };
  handler = createApi({
    dataDir: '/nonexistent', repo: { }, token: 'shared-write', accounts, mailer, baseUrl: BASE_URL,
    authOptions: {
      now: () => clock.t, hashParams: FAST, logger: () => {},
      hash: async (pw, params) => {
        if (gate.armed) {
          gate.armed = false;
          const entered = gate.entered; const wait = new Promise((r) => { gate.release = r; });
          entered(); await wait;
        }
        return hashPassword(pw, params);
      },
    },
  });
  gate.arm = () => { gate.armed = true; return new Promise((r) => { gate.entered = r; }); };
  return gate;
}
async function verifiedResetToken() {
  const reg = await register();
  await call('POST', '/api/auth/verify-email', { verifyToken: tokenFrom(mailer.last('verify').url) });
  await call('POST', '/api/auth/password-reset/request', { email: REG.email });
  await new Promise((r) => setImmediate(r));
  return { reg, t: tokenFrom(mailer.last('reset').url) };
}

test('password-reset/confirm: ハッシュ計算中に退会されたら 422 invalid_token で、password_hash は書かれず、トークンも未使用のまま', { skip }, async () => {
  const gate = useGatedHash();
  const { reg, t } = await verifiedResetToken();
  const before = accounts.getUser(reg.json.user.id).password_hash;
  const entered = gate.arm();
  const p = call('POST', '/api/auth/password-reset/confirm', { resetToken: t, newPassword: 'new-pass-word-2' });
  await entered;
  accounts.markUserDeleted(reg.json.user.id, clock.t);
  gate.release();
  const r = await p;
  assert.equal(r.status, 422); assert.equal(r.json.error.code, 'invalid_token');
  assert.equal(accounts.getUser(reg.json.user.id).password_hash, before);
  assert.equal(accounts.getEmailTokenByHash(hashToken(t)).used_at, null); // トークン未使用のまま
});

test('password-reset/confirm: ハッシュ計算中にメールが変わったら 422 invalid_token で、password_hash は書かれない', { skip }, async () => {
  const gate = useGatedHash();
  const { reg, t } = await verifiedResetToken();
  const before = accounts.getUser(reg.json.user.id).password_hash;
  const entered = gate.arm();
  const p = call('POST', '/api/auth/password-reset/confirm', { resetToken: t, newPassword: 'new-pass-word-2' });
  await entered;
  accounts.updateUser(reg.json.user.id, { email: 'new@example.test' });
  gate.release();
  const r = await p;
  assert.equal(r.status, 422); assert.equal(r.json.error.code, 'invalid_token');
  assert.equal(accounts.getUser(reg.json.user.id).password_hash, before);
  assert.equal(accounts.getEmailTokenByHash(hashToken(t)).used_at, null); // トークン未使用のまま
});

test('password-reset/confirm: 同じトークンの同時 2 本は 1 本 200・もう 1 本 422(トランザクション内の consume 失敗)。パスワードは先に通った方で、失敗は回数に記録される', { skip }, async () => {
  const gate = useGatedHash();
  const { t } = await verifiedResetToken();
  const winner = 'second-pass-word-2'; const loser = 'first-pass-word-1';
  // 1本目は最初の検証を通ってハッシュ計算中で止める。2本目はその間に最後まで通る。
  const entered = gate.arm();
  const first = call('POST', '/api/auth/password-reset/confirm', { resetToken: t, newPassword: loser });
  await entered;
  const second = await call('POST', '/api/auth/password-reset/confirm', { resetToken: t, newPassword: winner });
  assert.equal(second.status, 200);
  gate.release(); // 1本目は最初の検証を通過済みなので、失敗はトランザクション内の consume で起きる
  const firstRes = await first;
  assert.equal(firstRes.status, 422);
  assert.equal(firstRes.json.error.code, 'invalid_token');
  assert.equal((await call('POST', '/api/auth/login', { email: REG.email, password: loser })).status, 401);
  assert.equal((await call('POST', '/api/auth/login', { email: REG.email, password: winner })).status, 200);
  // 負けた 1 本が失敗として 1 回記録されている(残り max-1 回で 429)
  const bad = { resetToken: 'no-such-token', newPassword: 'new-pass-word-2' };
  for (let i = 0; i < LIMITS.resetConfirmIp.max - 1; i++) {
    assert.equal((await call('POST', '/api/auth/password-reset/confirm', bad)).status, 422);
  }
  assert.equal((await call('POST', '/api/auth/password-reset/confirm', bad)).status, 429);
});

test('password-reset/confirm: 無効なトークンは 422 で、回数制限に記録される', { skip }, async () => {
  const body = { resetToken: 'no-such-token', newPassword: 'new-pass-word-2' };
  for (let i = 0; i < LIMITS.resetConfirmIp.max; i++) {
    assert.equal((await call('POST', '/api/auth/password-reset/confirm', body)).status, 422);
  }
  assert.equal((await call('POST', '/api/auth/password-reset/confirm', body)).status, 429);
});

test('password-reset/request: 同じメールは 1 時間に 3 通まで(超えても応答は同じ)、IP は 429', { skip }, async () => {
  await register();
  await call('POST', '/api/auth/verify-email', { verifyToken: tokenFrom(mailer.last('verify').url) });
  const n0 = mailer.sent.length;
  for (let i = 0; i < LIMITS.resetRequestEmail.max + 2; i++) {
    const r = await call('POST', '/api/auth/password-reset/request', { email: REG.email });
    assert.deepEqual(r.json, { ok: true });
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(mailer.sent.length - n0, LIMITS.resetRequestEmail.max);
  let last;
  for (let i = 0; i < LIMITS.resetRequestIp.max; i++) last = await call('POST', '/api/auth/password-reset/request', { email: `x${i}@example.test` });
  assert.equal(last.status, 429);
});

test('GET /api/me: user・emailVerified・org(未所属は null、所属すれば id と name)', { skip }, async () => {
  const reg = await register();
  const me = await call('GET', '/api/me', undefined, { token: reg.json.token });
  assert.equal(me.json.user.id, reg.json.user.id);
  assert.equal(me.json.org, null);
  const org = accounts.createOrg({ name: 'テスト部', adminUserIds: [], now: clock.t });
  accounts.linkMember({ orgId: org.id, userId: reg.json.user.id, now: clock.t });
  const me2 = await call('GET', '/api/me', undefined, { token: reg.json.token });
  assert.deepEqual(me2.json.org, { id: org.id, name: 'テスト部' });
});

test('GET /api/me: orgs は未所属で []（org は null）。所属すれば {id,name,isAdmin}、org は orgs[0] の {id,name}', { skip }, async () => {
  const reg = await register();
  const tok = { token: reg.json.token };
  const me0 = await call('GET', '/api/me', undefined, tok);
  assert.deepEqual(me0.json.orgs, []);
  assert.equal(me0.json.org, null);
  const org = accounts.createOrg({ name: '管理部', adminUserIds: [reg.json.user.id], now: clock.t });
  accounts.linkMember({ orgId: org.id, userId: reg.json.user.id, now: clock.t });
  const me1 = await call('GET', '/api/me', undefined, tok);
  assert.deepEqual(me1.json.orgs, [{ id: org.id, name: '管理部', isAdmin: true }]);
  assert.deepEqual(me1.json.org, { id: org.id, name: '管理部' });
});

test('GET /api/me: orgs の並びは linked_at 昇順・同時刻は組織 ID 順。isAdmin は組織ごと。org === orgs[0]', { skip }, async () => {
  const reg = await register();
  const uid = reg.json.user.id;
  const mkOrg = (name, admins, at) => {
    const o = accounts.createOrg({ name, adminUserIds: admins, now: clock.t });
    accounts.linkMember({ orgId: o.id, userId: uid, now: at });
    return o;
  };
  const late = mkOrg('遅い部', [], clock.t + 100);
  const t1 = mkOrg('同時刻1', [uid], clock.t);
  const t2 = mkOrg('同時刻2', [], clock.t);
  const [first, second] = [t1, t2].sort((x, y) => (x.id < y.id ? -1 : 1));
  const me = await call('GET', '/api/me', undefined, { token: reg.json.token });
  assert.deepEqual(me.json.orgs.map((o) => o.id), [first.id, second.id, late.id]);
  assert.deepEqual(me.json.orgs.map((o) => o.isAdmin), [first.id === t1.id, second.id === t1.id, false]);
  assert.deepEqual(me.json.org, { id: first.id, name: first.name });
});

test('PATCH /api/me: 名前・所属・既定の公開範囲を更新。不正は 422', { skip }, async () => {
  const reg = await register();
  const r = await call('PATCH', '/api/me', { name: '新しい名前', defaultVisibility: 'org', affiliationText: '別の所属' }, { token: reg.json.token });
  assert.equal(r.status, 200);
  assert.equal(r.json.user.name, '新しい名前'); assert.equal(r.json.user.defaultVisibility, 'org');
  assert.equal(accounts.getUser(reg.json.user.id).affiliation_text, '別の所属');
  assert.equal((await call('PATCH', '/api/me', { defaultVisibility: 'x' }, { token: reg.json.token })).status, 422);
  assert.equal((await call('PATCH', '/api/me', {}, { token: reg.json.token })).status, 422);
  assert.equal((await call('PATCH', '/api/me', { name: 'x' })).status, 401);
});

test('PATCH /api/me: メール変更は再確認が必要で、組織の紐付けを外し、新アドレスへ確認メール。重複は 409', { skip }, async () => {
  const reg = await register();
  await register({ email: 'other@example.test' });
  await call('POST', '/api/auth/verify-email', { verifyToken: tokenFrom(mailer.sent.find((m) => m.to === 'taro@example.test').url) });
  const org = accounts.createOrg({ name: 'テスト部', adminUserIds: [], now: clock.t });
  accounts.replaceRoster(org.id, [{ email: 'taro@example.test', name: 'テスト太郎' }, { email: 'taro2@example.test', name: 'テスト太郎' }], clock.t);
  const rosterId = accounts.listRoster(org.id).find((r) => r.email === 'taro@example.test').id;
  accounts.linkMember({ orgId: org.id, userId: reg.json.user.id, rosterId, now: clock.t });

  assert.equal((await call('PATCH', '/api/me', { email: 'OTHER@example.test', password: REG.password }, { token: reg.json.token })).status, 409);
  const r = await call('PATCH', '/api/me', { email: 'Taro2@Example.test', password: REG.password }, { token: reg.json.token });
  assert.equal(r.status, 200);
  assert.equal(r.json.user.email, 'taro2@example.test');
  assert.equal(r.json.user.emailVerified, false);
  assert.equal(accounts.isMember(org.id, reg.json.user.id), false);
  assert.equal((await call('GET', '/api/me', undefined, { token: reg.json.token })).json.org, null);
  const mail = mailer.last('verify');
  assert.equal(mail.to, 'taro2@example.test');
  assert.equal((await call('POST', '/api/auth/verify-email', { verifyToken: tokenFrom(mail.url) })).status, 200);
  assert.equal((await call('GET', '/api/me', undefined, { token: reg.json.token })).json.emailVerified, true);
  assert.equal(accounts.isMember(org.id, reg.json.user.id), true); // 新メールで名簿に再照合される
  // 同じアドレスへの変更は何もしない(再確認も要らない)
  const same = await call('PATCH', '/api/me', { email: 'taro2@example.test' }, { token: reg.json.token });
  assert.equal(same.status, 200); assert.equal(same.json.user.emailVerified, true);
});

test('PATCH /api/me: roster_id が NULL のメンバー(組織の作成者)はメールを変えても組織に残る', { skip }, async () => {
  const reg = await register();
  const org = accounts.createOrg({ name: 'テスト部', adminUserIds: [reg.json.user.id], now: clock.t });
  accounts.linkMember({ orgId: org.id, userId: reg.json.user.id, rosterId: null, now: clock.t });
  const r = await call('PATCH', '/api/me', { email: 'creator2@example.test', password: REG.password }, { token: reg.json.token });
  assert.equal(r.status, 200);
  assert.equal(r.json.user.emailVerified, false);
  assert.equal(accounts.isMember(org.id, reg.json.user.id), true);
  assert.equal((await call('GET', '/api/me', undefined, { token: reg.json.token })).json.org.id, org.id);
  assert.equal(accounts.isOrgAdmin(org.id, reg.json.user.id), true); // 管理者のまま
});

test('PATCH /api/me: 組織 A の作成者(roster_id NULL)かつ組織 B の名簿メンバーは、メール変更で A に残り B から外れる', { skip }, async () => {
  const reg = await register();
  const orgA = accounts.createOrg({ name: 'テスト部A', adminUserIds: [reg.json.user.id], now: clock.t });
  accounts.linkMember({ orgId: orgA.id, userId: reg.json.user.id, rosterId: null, now: clock.t });
  const orgB = accounts.createOrg({ name: 'テスト部B', adminUserIds: [], now: clock.t });
  accounts.replaceRoster(orgB.id, [{ email: 'taro@example.test', name: 'テスト太郎' }], clock.t);
  const rosterId = accounts.listRoster(orgB.id)[0].id;
  accounts.linkMember({ orgId: orgB.id, userId: reg.json.user.id, rosterId, now: clock.t });
  const r = await call('PATCH', '/api/me', { email: 'creator3@example.test', password: REG.password }, { token: reg.json.token });
  assert.equal(r.status, 200);
  assert.equal(accounts.isMember(orgA.id, reg.json.user.id), true);
  assert.equal(accounts.isOrgAdmin(orgA.id, reg.json.user.id), true);
  assert.equal(accounts.isMember(orgB.id, reg.json.user.id), false);
});

test('PATCH /api/me: メールを再変更したら古い確認リンクは無効', { skip }, async () => {
  const reg = await register();
  await call('PATCH', '/api/me', { email: 'one@example.test', password: REG.password }, { token: reg.json.token });
  const first = tokenFrom(mailer.last('verify').url);
  await call('PATCH', '/api/me', { email: 'two@example.test', password: REG.password }, { token: reg.json.token });
  assert.equal((await call('POST', '/api/auth/verify-email', { verifyToken: first })).status, 422);
  assert.equal((await call('POST', '/api/auth/verify-email', { verifyToken: tokenFrom(mailer.last('verify').url) })).status, 200);
});

test('PATCH /api/me: 登録時の verify リンクは、メール変更後は 422 で、新アドレスは未確認のまま', { skip }, async () => {
  const reg = await register();
  const old = tokenFrom(mailer.last('verify').url);
  await call('PATCH', '/api/me', { email: 'new@example.test', password: REG.password }, { token: reg.json.token });
  assert.equal((await call('POST', '/api/auth/verify-email', { verifyToken: old })).status, 422);
  assert.equal((await call('GET', '/api/me', undefined, { token: reg.json.token })).json.emailVerified, false);
  // 新アドレス宛てのリンクなら確認できる
  assert.equal((await call('POST', '/api/auth/verify-email', { verifyToken: tokenFrom(mailer.last('verify').url) })).status, 200);
  assert.equal((await call('GET', '/api/me', undefined, { token: reg.json.token })).json.emailVerified, true);
});

test('PATCH /api/me: メール変更は本人ごとに 1 時間 3 回まで(429・Retry-After)。窓が過ぎれば再開', { skip }, async () => {
  const reg = await register();
  const patch = (e) => call('PATCH', '/api/me', { email: e, password: REG.password }, { token: reg.json.token });
  for (let i = 0; i < LIMITS.emailChange.max; i++) assert.equal((await patch(`n${i}@example.test`)).status, 200);
  const r = await patch('over@example.test');
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers.get('retry-after')) >= 1);
  assert.equal((await call('PATCH', '/api/me', { name: '名前だけ' }, { token: reg.json.token })).status, 200); // メール以外は数えない
  clock.t += LIMITS.emailChange.windowMs + 1000;
  assert.equal((await patch('after@example.test')).status, 200);
});

test('PATCH /api/me: 登録済みアドレスへの変更(409)も回数に数える。上限を超えたら 429', { skip }, async () => {
  const reg = await register();
  await register({ email: 'other@example.test' });
  const patch = (e) => call('PATCH', '/api/me', { email: e, password: REG.password }, { token: reg.json.token });
  for (let i = 0; i < LIMITS.emailChange.max; i++) {
    const r = await patch('other@example.test');
    assert.equal(r.status, 409); assert.equal(r.json.error.code, 'email_taken');
  }
  assert.equal((await patch('other@example.test')).status, 429); // 登録の有無を無制限に調べられない
  assert.equal((await patch('free@example.test')).status, 429);
});

test('verify-email: new_email が NULL の verify トークンは 422', { skip }, async () => {
  const reg = await register();
  const raw = 'legacy-null-new-email-token';
  accounts.createEmailToken({ userId: reg.json.user.id, purpose: 'verify', tokenHash: hashToken(raw), newEmail: null, expiresAt: clock.t + DAY });
  const r = await call('POST', '/api/auth/verify-email', { verifyToken: raw });
  assert.equal(r.status, 422); assert.equal(r.json.error.code, 'invalid_token');
  assert.equal(accounts.getUser(reg.json.user.id).email_verified_at, null);
});

test('DELETE /api/me: パスワード必須(誤りは 422)。成功で全トークン失効・個人情報の匿名化・同じメールで再登録できる', { skip }, async () => {
  const reg = await register();
  const org = accounts.createOrg({ name: 'テスト部', adminUserIds: [], now: clock.t });
  accounts.linkMember({ orgId: org.id, userId: reg.json.user.id, now: clock.t });
  assert.equal((await call('DELETE', '/api/me', { password: REG.password })).status, 401);
  const wrong = await call('DELETE', '/api/me', { password: 'wrong-pass-1' }, { token: reg.json.token });
  assert.equal(wrong.status, 422); assert.equal(wrong.json.error.code, 'invalid_password');
  assert.equal((await call('GET', '/api/me', undefined, { token: reg.json.token })).status, 200); // 消えていない
  const ok = await call('DELETE', '/api/me', { password: REG.password }, { token: reg.json.token });
  assert.deepEqual(ok.json, { ok: true });
  assert.match(ok.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await call('GET', '/api/me', undefined, { token: reg.json.token })).status, 401);
  const row = accounts.getUser(reg.json.user.id);
  assert.ok(row.deleted_at != null);
  assert.equal(row.name, null); assert.equal(row.affiliation_text, null); assert.equal(row.password_hash, null);
  assert.ok(!row.email.includes('taro'));
  assert.equal(accounts.isMember(org.id, reg.json.user.id), false);
  assert.equal((await register()).status, 200); // 同じメールで再登録できる
});

test('DELETE /api/me: org_admins の行が消える。他の管理者の行は残り、唯一の管理者でも組織は残る(管理者不在)', { skip }, async () => {
  const reg = await register();
  const uid = reg.json.user.id;
  const other = accounts.createUser({ email: 'other@example.test' });
  const shared = accounts.createOrg({ name: '共同部', adminUserIds: [uid, other.id], now: clock.t });
  const solo = accounts.createOrg({ name: '単独部', adminUserIds: [uid], now: clock.t });
  assert.equal((await call('DELETE', '/api/me', { password: REG.password }, { token: reg.json.token })).status, 200);
  assert.equal(accounts.isOrgAdmin(shared.id, uid), false);
  assert.equal(accounts.isOrgAdmin(solo.id, uid), false);
  assert.deepEqual(accounts.listOrgAdmins(shared.id), [other.id]);
  assert.deepEqual(accounts.listOrgAdmins(solo.id), []); // メンバーが本人以外にいないので引き継ぎ先なし(H25)
  assert.ok(accounts.getOrg(solo.id));
});

// ---- S2.3-P8 / H25: 唯一の管理者の退会と後任 ----
async function soloAdminSetup() {
  const reg = await register();
  const uid = reg.json.user.id;
  const a = accounts.createUser({ email: 'a@example.test' });
  const b = accounts.createUser({ email: 'b@example.test' });
  const org = accounts.createOrg({ name: '単独部', adminUserIds: [uid], now: clock.t });
  accounts.linkMember({ orgId: org.id, userId: uid, now: clock.t });
  accounts.linkMember({ orgId: org.id, userId: b.id, now: clock.t + 10 });
  accounts.linkMember({ orgId: org.id, userId: a.id, now: clock.t + 20 });
  return { reg, uid, a, b, org };
}
const del = (reg, body) => call('DELETE', '/api/me', { password: REG.password, ...body }, { token: reg.json.token });

test('DELETE /api/me: successors の指定で、指定した人が管理者になる', { skip }, async () => {
  const { reg, uid, a, org } = await soloAdminSetup();
  assert.equal((await del(reg, { successors: { [org.id]: a.id } })).status, 200);
  assert.deepEqual(accounts.listOrgAdmins(org.id), [a.id]);
  assert.ok(accounts.getUser(uid).deleted_at != null);
});

test('DELETE /api/me: 指定なしは linked_at 最古のメンバーへ自動(同時刻は user_id 昇順)', { skip }, async () => {
  const { reg, b, org } = await soloAdminSetup();
  assert.equal((await del(reg)).status, 200);
  assert.deepEqual(accounts.listOrgAdmins(org.id), [b.id]);
  // 同時刻: user_id 昇順
  const r2 = await register({ email: 'two@example.test' });
  const c = accounts.createUser({ email: 'c@example.test' });
  const d = accounts.createUser({ email: 'd@example.test' });
  const org2 = accounts.createOrg({ name: '二部', adminUserIds: [r2.json.user.id], now: clock.t });
  accounts.linkMember({ orgId: org2.id, userId: r2.json.user.id, now: clock.t - 5 });
  accounts.linkMember({ orgId: org2.id, userId: c.id, now: clock.t });
  accounts.linkMember({ orgId: org2.id, userId: d.id, now: clock.t });
  assert.equal((await del(r2)).status, 200);
  assert.deepEqual(accounts.listOrgAdmins(org2.id), [[c.id, d.id].sort()[0]]);
});

test('DELETE /api/me: メンバーが本人だけなら管理者不在のまま組織は残る', { skip }, async () => {
  const reg = await register();
  const org = accounts.createOrg({ name: '独り部', adminUserIds: [reg.json.user.id], now: clock.t });
  accounts.linkMember({ orgId: org.id, userId: reg.json.user.id, now: clock.t });
  assert.equal((await del(reg)).status, 200);
  assert.deepEqual(accounts.listOrgAdmins(org.id), []);
  assert.ok(accounts.getOrg(org.id));
});

test('DELETE /api/me: 他にも管理者がいる組織では successors を無視する', { skip }, async () => {
  const reg = await register();
  const uid = reg.json.user.id;
  const other = accounts.createUser({ email: 'other@example.test' });
  const m = accounts.createUser({ email: 'm@example.test' });
  const org = accounts.createOrg({ name: '共同部', adminUserIds: [uid, other.id], now: clock.t });
  for (const u of [uid, other.id, m.id]) accounts.linkMember({ orgId: org.id, userId: u, now: clock.t });
  assert.equal((await del(reg, { successors: { [org.id]: m.id } })).status, 200);
  assert.deepEqual(accounts.listOrgAdmins(org.id), [other.id]);
  // 無指定でも勝手に足さない
  const r2 = await register({ email: 'two@example.test' });
  const org2 = accounts.createOrg({ name: '共同2', adminUserIds: [r2.json.user.id, other.id], now: clock.t });
  accounts.linkMember({ orgId: org2.id, userId: m.id, now: clock.t });
  assert.equal((await del(r2)).status, 200);
  assert.deepEqual(accounts.listOrgAdmins(org2.id), [other.id]);
});

test('DELETE /api/me: successors が不正なら 422 で何も変わらない', { skip }, async () => {
  const { reg, uid, a, org } = await soloAdminSetup();
  const stranger = accounts.createUser({ email: 's@example.test' });
  const foreign = accounts.createOrg({ name: '他部', adminUserIds: [stranger.id], now: clock.t });
  const bads = [
    { [org.id]: stranger.id }, // メンバーでない
    { [org.id]: uid }, // 本人
    { [foreign.id]: a.id }, // 管理していない組織
    { nope: a.id }, // 存在しない組織
    { [org.id]: 5 }, { [org.id]: '' }, [a.id], 'x', null, // 形が不正
  ];
  for (const bad of bads) {
    const r = await del(reg, { successors: bad });
    assert.equal(r.status, 422, JSON.stringify(bad));
    assert.equal(r.json.error.code, 'invalid_input');
  }
  assert.equal(accounts.getUser(uid).deleted_at, null);
  assert.deepEqual(accounts.listOrgAdmins(org.id), [uid]);
  assert.equal((await call('GET', '/api/me', undefined, { token: reg.json.token })).status, 200);
});

test('DELETE /api/me: 途中で例外なら引き継ぎも退会も巻き戻る', { skip }, async () => {
  const { reg, uid, org } = await soloAdminSetup();
  const orig = accounts.markUserDeleted;
  accounts.markUserDeleted = () => { throw new Error('boom'); };
  try {
    const r = await del(reg);
    assert.ok(r.status >= 500);
  } finally { accounts.markUserDeleted = orig; }
  assert.deepEqual(accounts.listOrgAdmins(org.id), [uid]);
  assert.equal(accounts.getUser(uid).deleted_at, null);
  assert.ok(accounts.isMember(org.id, uid));
  assert.equal((await call('GET', '/api/me', undefined, { token: reg.json.token })).status, 200);
});

test('DELETE /api/me: パスワード違い(422)・回数制限(429)のとき引き継ぎは起きない', { skip }, async () => {
  const { reg, uid, a, org } = await soloAdminSetup();
  const wrong = await call('DELETE', '/api/me', { password: 'wrong-pass-1', successors: { [org.id]: a.id } }, { token: reg.json.token });
  assert.equal(wrong.status, 422); assert.equal(wrong.json.error.code, 'invalid_password');
  assert.deepEqual(accounts.listOrgAdmins(org.id), [uid]);
  let last;
  for (let i = 0; i < LIMITS.deletePassword.max + 1; i++) last = await call('DELETE', '/api/me', { password: 'wrong-pass-1', successors: { [org.id]: a.id } }, { token: reg.json.token });
  assert.equal(last.status, 429);
  const good = await del(reg, { successors: { [org.id]: a.id } });
  assert.equal(good.status, 429);
  assert.deepEqual(accounts.listOrgAdmins(org.id), [uid]);
});

test('DELETE /api/me: org_admins を消した後の段階(updateUser)で例外でも、全組織の管理者行・メンバー・本人が巻き戻る', { skip }, async () => {
  const { reg, uid, a, org } = await soloAdminSetup();
  const other = accounts.createUser({ email: 'other@example.test' });
  const shared = accounts.createOrg({ name: '共同部', adminUserIds: [uid, other.id], now: clock.t });
  accounts.linkMember({ orgId: shared.id, userId: uid, now: clock.t });
  const orig = accounts.updateUser;
  accounts.updateUser = () => { throw new Error('boom'); };
  try {
    const r = await del(reg, { successors: { [org.id]: a.id } });
    assert.ok(r.status >= 500);
  } finally { accounts.updateUser = orig; }
  assert.deepEqual(accounts.listOrgAdmins(org.id), [uid]); // 後任の追加も、本人の行の削除も戻る
  assert.deepEqual(accounts.listOrgAdmins(shared.id), [other.id, uid].sort());
  assert.ok(accounts.isMember(org.id, uid)); assert.ok(accounts.isMember(shared.id, uid));
  assert.equal(accounts.getUser(uid).deleted_at, null);
  assert.equal((await call('GET', '/api/me', undefined, { token: reg.json.token })).status, 200); // トークンも失効していない
});

test('DELETE /api/me: 後任指定・自動引き継ぎ・他にも管理者がいる組織が 1 回の退会で同時にあっても、それぞれ H25 どおり', { skip }, async () => {
  const reg = await register();
  const uid = reg.json.user.id;
  const [p, q, r, s, o] = ['p', 'q', 'r', 's', 'o'].map((n) => accounts.createUser({ email: `${n}@example.test` }));
  // 指定あり: 最古は q だが p を指定
  const picked = accounts.createOrg({ name: '指定部', adminUserIds: [uid], now: clock.t });
  accounts.linkMember({ orgId: picked.id, userId: uid, now: clock.t });
  accounts.linkMember({ orgId: picked.id, userId: q.id, now: clock.t + 1 });
  accounts.linkMember({ orgId: picked.id, userId: p.id, now: clock.t + 2 });
  // 指定なし: 最古の r へ自動
  const auto = accounts.createOrg({ name: '自動部', adminUserIds: [uid], now: clock.t });
  accounts.linkMember({ orgId: auto.id, userId: uid, now: clock.t });
  accounts.linkMember({ orgId: auto.id, userId: r.id, now: clock.t + 1 });
  accounts.linkMember({ orgId: auto.id, userId: s.id, now: clock.t + 2 });
  // 他にも管理者: 引き継ぎなし(s はメンバーだが足されない)
  const shared = accounts.createOrg({ name: '共同部', adminUserIds: [uid, o.id], now: clock.t });
  for (const u of [uid, o.id, s.id]) accounts.linkMember({ orgId: shared.id, userId: u, now: clock.t });
  assert.equal((await del(reg, { successors: { [picked.id]: p.id } })).status, 200);
  assert.deepEqual(accounts.listOrgAdmins(picked.id), [p.id]);
  assert.deepEqual(accounts.listOrgAdmins(auto.id), [r.id]);
  assert.deepEqual(accounts.listOrgAdmins(shared.id), [o.id]);
  assert.deepEqual(accounts.listOrgIdsAdministeredBy(uid), []);
  assert.ok(accounts.getUser(uid).deleted_at != null);
});

test('DELETE /api/me: 他にも管理者がいる組織の successors は、非メンバー・本人を指していても無視され 200', { skip }, async () => {
  const reg = await register();
  const uid = reg.json.user.id;
  const other = accounts.createUser({ email: 'other@example.test' });
  const stranger = accounts.createUser({ email: 'stranger@example.test' });
  const org = accounts.createOrg({ name: '共同部', adminUserIds: [uid, other.id], now: clock.t });
  for (const u of [uid, other.id]) accounts.linkMember({ orgId: org.id, userId: u, now: clock.t });
  const r1 = await del(reg, { successors: { [org.id]: stranger.id } }); // 非メンバー
  assert.equal(r1.status, 200);
  assert.deepEqual(accounts.listOrgAdmins(org.id), [other.id]);
  const reg2 = await register({ email: 'two@example.test' });
  const org2 = accounts.createOrg({ name: '共同2', adminUserIds: [reg2.json.user.id, other.id], now: clock.t });
  accounts.linkMember({ orgId: org2.id, userId: reg2.json.user.id, now: clock.t });
  const r2 = await del(reg2, { successors: { [org2.id]: reg2.json.user.id } }); // 本人
  assert.equal(r2.status, 200);
  assert.deepEqual(accounts.listOrgAdmins(org2.id), [other.id]);
});

test('DELETE /api/me: 誤パスワードの連続は 429(本人ごと)', { skip }, async () => {
  const reg = await register();
  let last;
  for (let i = 0; i < LIMITS.deletePassword.max + 1; i++) last = await call('DELETE', '/api/me', { password: 'wrong-pass-1' }, { token: reg.json.token });
  assert.equal(last.status, 429);
});

test('register: 同じ IP からの試行は 1 時間に 10 回まで(429)', { skip }, async () => {
  let last;
  for (let i = 0; i < LIMITS.register.max + 1; i++) last = await register({ email: `u${i}@example.test` });
  assert.equal(last.status, 429);
});

test('accounts が無い(STORAGE=file)ときは 503、他の API は従来どおり', { skip }, async () => {
  const plain = createApi({ dataDir: '/nonexistent', repo: {}, token: 'shared-write' });
  const prev = handler; handler = plain;
  try {
    const r = await call('POST', '/api/auth/login', { email: 'a@example.test', password: 'x' });
    assert.equal(r.status, 503); assert.equal(r.json.error.code, 'accounts_unavailable');
    assert.equal((await call('GET', '/api/me')).status, 503);
    assert.equal((await call('GET', '/api/health')).status, 200);
  } finally { handler = prev; }
});

// ---- 回数制限は、パスワードの照合を待つ間の同時の試行も数える ----
const statuses = (rs) => rs.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] || 0) + 1 }), {});

test('login: 誤ったパスワードを同時に 40 件送っても、401 はメールごとの上限まで(残りは 429)', { skip }, async () => {
  await register();
  const rs = await Promise.all(Array.from({ length: 40 }, () => call('POST', '/api/auth/login', { email: REG.email, password: 'wrong-pass-1' })));
  assert.deepEqual(statuses(rs), { 401: LIMITS.loginEmail.max, 429: 40 - LIMITS.loginEmail.max });
});

test('login: 違うメールを同時に 40 件送っても、401 は IP ごとの上限まで', { skip }, async () => {
  const rs = await Promise.all(Array.from({ length: 40 }, (_, i) => call('POST', '/api/auth/login', { email: `nobody${i}@example.test`, password: 'wrong-pass-1' })));
  assert.deepEqual(statuses(rs), { 401: LIMITS.loginIp.max, 429: 40 - LIMITS.loginIp.max });
});

test('login: 成功は回数に残らない(25 回続けても 429 にならず、IP のほかの失敗は残る)', { skip }, async () => {
  await register();
  const login = (password, email = REG.email) => call('POST', '/api/auth/login', { email, password });
  for (let i = 0; i < 25; i++) assert.equal((await login(REG.password)).status, 200, `${i}`);
  for (let i = 0; i < LIMITS.loginIp.max - 1; i++) assert.equal((await login('wrong-pass-1', `nobody${i}@example.test`)).status, 401);
  assert.equal((await login(REG.password)).status, 200);
  assert.equal((await login('wrong-pass-1', 'last@example.test')).status, 401); // IP の上限ちょうど
  assert.equal((await login(REG.password)).status, 429);
});

test('DELETE /api/me: 誤ったパスワードを同時に送っても、422 は上限まで(残りは 429)', { skip }, async () => {
  const reg = await register();
  const rs = await Promise.all(Array.from({ length: 12 }, () => call('DELETE', '/api/me', { password: 'wrong-pass-1' }, { token: reg.json.token })));
  assert.deepEqual(statuses(rs), { 422: LIMITS.deletePassword.max, 429: 12 - LIMITS.deletePassword.max });
});

// ---- PATCH /api/me のメール変更は今のパスワードが必要 ----
const change = (token, email, password) => call('PATCH', '/api/me', password === undefined ? { email } : { email, password }, { token });

test('PATCH /api/me: メールの変更は今のパスワードが無い・違うと 422 invalid_password。何も変わらず、登録済みかも分からない', { skip }, async () => {
  const reg = await register();
  await register({ email: 'other@example.test' });
  const sent = mailer.sent.length;
  for (const password of [undefined, '', null, 12345678]) {
    const r = await change(reg.json.token, 'new@example.test', password);
    assert.equal(r.status, 422, `${password}`);
    assert.deepEqual(r.json.error, { code: 'invalid_password', message: 'メールアドレスの変更には、今のパスワードが必要です' });
  }
  for (const email of ['new@example.test', 'other@example.test']) {
    const r = await change(reg.json.token, email, 'wrong-pass-1');
    assert.equal(r.status, 422);
    assert.deepEqual(r.json.error, { code: 'invalid_password', message: 'パスワードが違います' });
  }
  assert.equal(accounts.getUser(reg.json.user.id).email, REG.email);
  assert.equal(mailer.sent.length, sent);
  // メールが今と同じ・無いときは、パスワードは要らない
  assert.equal((await change(reg.json.token, 'TARO@example.test')).status, 200);
  assert.equal((await call('PATCH', '/api/me', { name: '改名' }, { token: reg.json.token })).status, 200);
});

test('PATCH /api/me: パスワードは保存も応答もしない', { skip }, async () => {
  const reg = await register();
  const hashBefore = accounts.getUser(reg.json.user.id).password_hash;
  const r = await call('PATCH', '/api/me', { email: 'new@example.test', password: REG.password }, { token: reg.json.token });
  assert.equal(r.status, 200);
  assert.ok(!r.text.includes(REG.password));
  const row = accounts.getUser(reg.json.user.id);
  assert.equal(row.password_hash, hashBefore);
  assert.ok(!Object.values(row).includes(REG.password));
  assert.ok(!JSON.stringify(mailer.sent).includes(REG.password));
});

test('PATCH /api/me: パスワードの失敗は本人ごとに 15 分 5 回まで。失敗はメール変更の回数を使わない', { skip }, async () => {
  const reg = await register();
  const other = await register({ email: 'other@example.test' });
  for (let i = 0; i < LIMITS.emailPassword.max - 1; i++) assert.equal((await change(reg.json.token, 'new@example.test', 'wrong-pass-1')).status, 422);
  // 成功は数えないので、メール変更の上限(3 回)まで続けて変えられる
  for (let i = 0; i < LIMITS.emailChange.max; i++) assert.equal((await change(reg.json.token, `n${i}@example.test`, REG.password)).status, 200, `${i}`);
  assert.equal((await change(reg.json.token, 'over@example.test', REG.password)).status, 429); // メール変更の上限
  assert.equal((await change(reg.json.token, 'over@example.test', 'wrong-pass-1')).status, 422); // 判定はパスワードが先。5 回目の失敗
  const r = await change(reg.json.token, 'over@example.test', 'wrong-pass-1');
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers.get('retry-after')) >= 1);
  clock.t += LIMITS.emailPassword.windowMs + 1000;
  assert.equal((await change(reg.json.token, 'over@example.test', 'wrong-pass-1')).status, 422);
  assert.equal((await change(other.json.token, 'other2@example.test', REG.password)).status, 200); // ほかの人は別
});

test('PATCH /api/me: 誤ったパスワードを同時に送っても、422 は上限まで(残りは 429)', { skip }, async () => {
  const reg = await register();
  const rs = await Promise.all(Array.from({ length: 12 }, () => change(reg.json.token, 'new@example.test', 'wrong-pass-1')));
  assert.deepEqual(statuses(rs), { 422: LIMITS.emailPassword.max, 429: 12 - LIMITS.emailPassword.max });
});

test('PATCH /api/me: パスワードの照合を待つ間に本人の状態が変わったら、メールを変えない', { skip }, async () => {
  const cases = [
    ['トークン失効', (id) => accounts.revokeAllAuthTokens(id, clock.t), 401, 'unauthorized'],
    ['退会', (id) => accounts.markUserDeleted(id, clock.t), 401, 'unauthorized'],
    ['メールの変更', (id) => accounts.updateUser(id, { email: 'elsewhere@example.test' }), 409, 'conflict'],
    ['パスワードの変更', (id) => accounts.updateUser(id, { passwordHash: 'changed' }), 409, 'conflict'],
  ];
  const orig = accounts.getAuthTokenByHash;
  for (const [i, [label, mutate, status, code]] of cases.entries()) {
    const reg = await register({ email: `race${i}@example.test` });
    const sent = mailer.sent.length;
    let armed = true;
    // 認証の直後(照合の await の間)に変える。
    accounts.getAuthTokenByHash = (hash) => {
      const row = orig.call(accounts, hash);
      if (armed) { armed = false; queueMicrotask(() => mutate(reg.json.user.id)); }
      return row;
    };
    try {
      const r = await change(reg.json.token, `new${i}@example.test`, REG.password);
      assert.equal(r.status, status, label);
      assert.equal(r.json.error.code, code, label);
    } finally { accounts.getAuthTokenByHash = orig; }
    assert.equal(accounts.getUserByEmail(`new${i}@example.test`) ?? null, null, label);
    assert.equal(mailer.sent.length, sent, label);
  }
});

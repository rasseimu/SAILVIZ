// test/invites-api.test.js — 招待コード(repo と API)。合成データのみ。node:sqlite が要る(Node 24)。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApi } from '../server/api.js';

const [major] = process.versions.node.split('.').map(Number);
const skip = major >= 24 ? undefined : 'node:sqlite(Node >=24)が要る';
const MIG_DIR = fileURLToPath(new URL('../server/db/migrations/', import.meta.url));
const DAY = 24 * 60 * 60 * 1000;

let server, base, db, accounts, clock, issueAuthToken, seq = 0;

const mkUser = (verified = true) => {
  seq += 1;
  const u = accounts.createUser({ email: `inv${seq}@example.test`, name: `I${seq}`, passwordHash: 'x', now: clock });
  if (verified) accounts.markEmailVerified(u.id, clock);
  return { user: u, tok: issueAuthToken(accounts, u.id, clock).token };
};
const mkOrg = () => {
  const admin = mkUser();
  const org = accounts.createOrg({ name: 'テスト組織', adminUserIds: [admin.user.id], now: clock });
  accounts.linkMember({ orgId: org.id, userId: admin.user.id, rosterId: null, now: clock });
  return { admin, org };
};
const call = (method, path, tok, body) => fetch(`${base}${path}`, {
  method,
  headers: { 'content-type': 'application/json', ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});
const mkInvite = async (org, admin, body = {}) => (await call('POST', `/api/orgs/${org.id}/invites`, admin.tok, body)).json();

before(async () => {
  if (skip) return;
  const { openDb } = await import('../server/db/connection.js');
  const { migrate, loadMigrations } = await import('../server/db/migrate.js');
  const { createAccountsRepo } = await import('../server/repos/accountsRepo.js');
  ({ issueAuthToken } = await import('../server/accountAuth.js'));
  db = openDb(':memory:');
  migrate(db, loadMigrations(MIG_DIR));
  accounts = createAccountsRepo({ db });
  clock = 1_000_000;
  const api = createApi({
    repo: {}, token: 'shared-secret', accounts, baseUrl: 'https://example.test/', authOptions: { now: () => clock },
  });
  server = createServer(async (req, res) => { if (await api(req, res)) return; res.writeHead(404).end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (skip) return;
  await new Promise((r) => server.close(r));
  db.close();
});

// ---------- repo ----------
test('repo: createInvite は inv_ の id・member・use_count 0、code は一意', { skip }, () => {
  const { admin, org } = mkOrg();
  const a = accounts.createInvite({ orgId: org.id, createdByUserId: admin.user.id, now: clock });
  const b = accounts.createInvite({ orgId: org.id, createdByUserId: admin.user.id, now: clock });
  assert.match(a.id, /^inv_/);
  assert.equal(a.role, 'member');
  assert.equal(a.use_count, 0);
  assert.equal(a.expires_at, null);
  assert.equal(a.max_uses, null);
  assert.notEqual(a.code, b.code);
  assert.equal(accounts.getInviteByCode(a.code).id, a.id);
});

test('repo: acceptInvite は use_count を加算し roster_id=NULL で参加させる', { skip }, () => {
  const { admin, org } = mkOrg();
  const inv = accounts.createInvite({ orgId: org.id, createdByUserId: admin.user.id, now: clock });
  const u = mkUser();
  const r = accounts.acceptInvite({ code: inv.code, userId: u.user.id, now: clock });
  assert.deepEqual(r, { status: 'joined', orgId: org.id });
  assert.equal(accounts.getInvite(inv.id).use_count, 1);
  const m = accounts.listMembers(org.id).find((x) => x.user_id === u.user.id);
  assert.equal(m.roster_id, null);
  assert.equal(m.linked_at, clock);
});

test('repo: 既参加は already で加算しない', { skip }, () => {
  const { admin, org } = mkOrg();
  const inv = accounts.createInvite({ orgId: org.id, createdByUserId: admin.user.id, now: clock });
  assert.equal(accounts.acceptInvite({ code: inv.code, userId: admin.user.id, now: clock }).status, 'already');
  assert.equal(accounts.getInvite(inv.id).use_count, 0);
});

test('repo: max_uses は超えない(上限で exhausted、参加も増えない)', { skip }, () => {
  const { admin, org } = mkOrg();
  const inv = accounts.createInvite({ orgId: org.id, createdByUserId: admin.user.id, maxUses: 2, now: clock });
  const us = [mkUser(), mkUser(), mkUser()];
  const out = us.map((u) => accounts.acceptInvite({ code: inv.code, userId: u.user.id, now: clock }).status);
  assert.deepEqual(out, ['joined', 'joined', 'exhausted']);
  assert.equal(accounts.getInvite(inv.id).use_count, 2);
  assert.equal(accounts.isMember(org.id, us[2].user.id), false);
});

test('repo: 失敗(挿入エラー)なら use_count の加算も巻き戻る', { skip }, () => {
  const { admin, org } = mkOrg();
  const inv = accounts.createInvite({ orgId: org.id, createdByUserId: admin.user.id, now: clock });
  assert.throws(() => accounts.acceptInvite({ code: inv.code, userId: undefined, now: clock })); // user_id NOT NULL 違反
  assert.equal(accounts.getInvite(inv.id).use_count, 0);
});

test('repo: revokeInvite は組織を縛る。listActiveInvites は無効なものを除く', { skip }, () => {
  const { admin, org } = mkOrg();
  const other = mkOrg();
  const live = accounts.createInvite({ orgId: org.id, createdByUserId: admin.user.id, now: clock });
  const dead = accounts.createInvite({ orgId: org.id, createdByUserId: admin.user.id, now: clock });
  const exp = accounts.createInvite({ orgId: org.id, createdByUserId: admin.user.id, expiresAt: clock + 10, now: clock });
  const full = accounts.createInvite({ orgId: org.id, createdByUserId: admin.user.id, maxUses: 1, now: clock });
  accounts.acceptInvite({ code: full.code, userId: mkUser().user.id, now: clock });
  assert.equal(accounts.revokeInvite(other.org.id, dead.id, clock), false); // 他組織からは失効できない
  assert.equal(accounts.revokeInvite(org.id, dead.id, clock), true);
  assert.equal(accounts.revokeInvite(org.id, dead.id, clock), false);
  const ids = (t) => accounts.listActiveInvites(org.id, t).map((i) => i.id).sort();
  assert.deepEqual(ids(clock), [exp.id, live.id].sort());
  assert.deepEqual(ids(clock + 10), [live.id]);
});

// ---------- API: 作成・一覧・失効 ----------
test('POST invites: 未認証 401・共有トークン 401・一般メンバー 403・未知の組織 404', { skip }, async () => {
  const { org } = mkOrg();
  const member = mkUser();
  accounts.linkMember({ orgId: org.id, userId: member.user.id, rosterId: null, now: clock });
  assert.equal((await call('POST', `/api/orgs/${org.id}/invites`, null, {})).status, 401);
  assert.equal((await call('POST', `/api/orgs/${org.id}/invites`, 'shared-secret', {})).status, 401);
  assert.equal((await call('POST', `/api/orgs/${org.id}/invites`, member.tok, {})).status, 403);
  assert.equal((await call('POST', `/api/orgs/${org.id}/invites`, mkUser().tok, {})).status, 403);
  assert.equal((await call('POST', '/api/orgs/o_none/invites', member.tok, {})).status, 404);
});

test('POST invites: 管理者は発行でき、応答は {id,code,url,expiresAt,maxUses}', { skip }, async () => {
  const { admin, org } = mkOrg();
  const r = await call('POST', `/api/orgs/${org.id}/invites`, admin.tok, { expiresInDays: 7, maxUses: 5 });
  assert.equal(r.status, 201);
  const j = await r.json();
  assert.deepEqual(Object.keys(j).sort(), ['code', 'expiresAt', 'id', 'maxUses', 'url']);
  assert.match(j.id, /^inv_/);
  assert.equal(j.expiresAt, clock + 7 * DAY);
  assert.equal(j.maxUses, 5);
  assert.equal(j.url, `https://example.test/?invite=${j.code}`);
  const none = await mkInvite(org, admin, {});
  assert.equal(none.expiresAt, null);
  assert.equal(none.maxUses, null);
});

test('POST invites: 範囲外・型違い・配列本文は 422', { skip }, async () => {
  const { admin, org } = mkOrg();
  for (const b of [{ expiresInDays: 0 }, { expiresInDays: 366 }, { expiresInDays: '7' }, { maxUses: 0 }, { maxUses: 1001 }, { maxUses: 1.5 }]) {
    const r = await call('POST', `/api/orgs/${org.id}/invites`, admin.tok, b);
    assert.equal(r.status, 422, JSON.stringify(b));
    assert.equal((await r.json()).error.code, 'invalid_input');
  }
  assert.equal((await call('POST', `/api/orgs/${org.id}/invites`, admin.tok, [])).status, 422);
});

test('GET invites: 管理者だけ。有効なものだけ useCount 付きで返す', { skip }, async () => {
  const { admin, org } = mkOrg();
  const a = await mkInvite(org, admin, { maxUses: 3 });
  const b = await mkInvite(org, admin, {});
  await call('POST', `/api/orgs/${org.id}/invites/${b.id}/revoke`, admin.tok);
  await call('POST', `/api/invites/${a.code}/accept`, mkUser().tok);
  assert.equal((await call('GET', `/api/orgs/${org.id}/invites`, null)).status, 401);
  assert.equal((await call('GET', `/api/orgs/${org.id}/invites`, mkUser().tok)).status, 403);
  const r = await call('GET', `/api/orgs/${org.id}/invites`, admin.tok);
  assert.equal(r.status, 200);
  const list = await r.json();
  assert.equal(list.length, 1);
  assert.deepEqual(list[0], { id: a.id, code: a.code, url: a.url, expiresAt: null, maxUses: 3, useCount: 1 });
});

test('revoke: 管理者は失効でき {ok:true}。他組織の管理者は 403 で失効できない', { skip }, async () => {
  const { admin, org } = mkOrg();
  const other = mkOrg();
  const inv = await mkInvite(org, admin);
  assert.equal((await call('POST', `/api/orgs/${org.id}/invites/${inv.id}/revoke`, null)).status, 401);
  assert.equal((await call('POST', `/api/orgs/${org.id}/invites/${inv.id}/revoke`, other.admin.tok)).status, 403);
  // 自組織の URL に他組織の招待 ID を混ぜても失効しない
  const mine = await mkInvite(other.org, other.admin);
  assert.equal((await call('POST', `/api/orgs/${other.org.id}/invites/${inv.id}/revoke`, other.admin.tok)).status, 404);
  assert.equal(accounts.getInvite(inv.id).revoked_at, null);
  assert.equal((await call('POST', `/api/orgs/${org.id}/invites/inv_none/revoke`, admin.tok)).status, 404);
  const r = await call('POST', `/api/orgs/${org.id}/invites/${inv.id}/revoke`, admin.tok);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  assert.equal((await call('POST', `/api/orgs/${org.id}/invites/${inv.id}/revoke`, admin.tok)).status, 200); // 冪等
  assert.equal(accounts.getInvite(mine.id).revoked_at, null);
});

// ---------- API: プレビュー・参加 ----------
test('GET /api/invites/:code: 401・未知 404、有効なら秘密なしで返す(メール未確認でも見られる)', { skip }, async () => {
  const { admin, org } = mkOrg();
  const inv = await mkInvite(org, admin);
  assert.equal((await call('GET', `/api/invites/${inv.code}`, null)).status, 401);
  const un = await call('GET', `/api/invites/${inv.code}`, mkUser(false).tok);
  assert.equal(un.status, 200);
  assert.equal((await un.json()).valid, true);
  const u = mkUser();
  assert.equal((await call('GET', '/api/invites/nope', u.tok)).status, 404);
  const r = await call('GET', `/api/invites/${inv.code}`, u.tok);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { orgId: org.id, orgName: 'テスト組織', valid: true });
  assert.equal(accounts.isMember(org.id, u.user.id), false); // プレビューでは参加しない
});

test('GET /api/invites/:code: 失効/期限切れ/上限超過は valid:false と reason', { skip }, async () => {
  const { admin, org } = mkOrg();
  const u = mkUser();
  const rev = await mkInvite(org, admin);
  await call('POST', `/api/orgs/${org.id}/invites/${rev.id}/revoke`, admin.tok);
  const exp = await mkInvite(org, admin, { expiresInDays: 1 });
  const full = await mkInvite(org, admin, { maxUses: 1 });
  await call('POST', `/api/invites/${full.code}/accept`, mkUser().tok);
  clock += 2 * DAY;
  try {
    const reason = async (i) => (await (await call('GET', `/api/invites/${i.code}`, u.tok)).json());
    assert.deepEqual(await reason(rev), { orgId: org.id, orgName: 'テスト組織', valid: false, reason: 'revoked' });
    assert.equal((await reason(exp)).reason, 'expired');
    assert.equal((await reason(full)).reason, 'exhausted');
  } finally { clock -= 2 * DAY; }
});

test('accept: 401・未知 404、メール未確認でも参加できる', { skip }, async () => {
  const { admin, org } = mkOrg();
  const inv = await mkInvite(org, admin);
  assert.equal((await call('POST', `/api/invites/${inv.code}/accept`, null)).status, 401);
  assert.equal(accounts.getInvite(inv.id).use_count, 0);
  const un = mkUser(false);
  const r = await call('POST', `/api/invites/${inv.code}/accept`, un.tok);
  assert.equal(r.status, 200);
  assert.equal(accounts.isMember(org.id, un.user.id), true);
  assert.equal(accounts.getInvite(inv.id).use_count, 1);
  assert.equal((await call('POST', '/api/invites/nope/accept', mkUser().tok)).status, 404);
});

test('accept: 参加できて {orgId}、use_count が増え、2回目は冪等 200(加算なし)', { skip }, async () => {
  const { admin, org } = mkOrg();
  const inv = await mkInvite(org, admin, { maxUses: 5 });
  const u = mkUser();
  const r = await call('POST', `/api/invites/${inv.code}/accept`, u.tok);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { orgId: org.id });
  assert.equal(accounts.isMember(org.id, u.user.id), true);
  assert.equal(accounts.isOrgAdmin(org.id, u.user.id), false); // 管理者にはならない
  assert.equal(accounts.getInvite(inv.id).use_count, 1);
  const r2 = await call('POST', `/api/invites/${inv.code}/accept`, u.tok);
  assert.equal(r2.status, 200);
  assert.deepEqual(await r2.json(), { orgId: org.id });
  assert.equal(accounts.getInvite(inv.id).use_count, 1);
  // 管理者(既参加)も 200
  assert.equal((await call('POST', `/api/invites/${inv.code}/accept`, admin.tok)).status, 200);
});

test('accept: 失効・期限切れ・上限超過は 410(理由別の code)で参加しない', { skip }, async () => {
  const { admin, org } = mkOrg();
  const rev = await mkInvite(org, admin);
  await call('POST', `/api/orgs/${org.id}/invites/${rev.id}/revoke`, admin.tok);
  const exp = await mkInvite(org, admin, { expiresInDays: 1 });
  const full = await mkInvite(org, admin, { maxUses: 1 });
  await call('POST', `/api/invites/${full.code}/accept`, mkUser().tok);
  clock += 2 * DAY;
  try {
    for (const [inv, code] of [[rev, 'invite_revoked'], [exp, 'invite_expired'], [full, 'invite_exhausted']]) {
      const u = mkUser();
      const r = await call('POST', `/api/invites/${inv.code}/accept`, u.tok);
      assert.equal(r.status, 410, code);
      assert.equal((await r.json()).error.code, code);
      assert.equal(accounts.isMember(org.id, u.user.id), false);
    }
  } finally { clock -= 2 * DAY; }
});

test('accept: 既参加者は失効・期限切れ・上限超過の招待でも 200(use_count 不変。既参加の判定が先)', { skip }, async () => {
  const { admin, org } = mkOrg();
  const rev = await mkInvite(org, admin);
  const exp = await mkInvite(org, admin, { expiresInDays: 1 });
  const full = await mkInvite(org, admin, { maxUses: 1 });
  await call('POST', `/api/invites/${full.code}/accept`, mkUser().tok);
  const member = mkUser();
  accounts.linkMember({ orgId: org.id, userId: member.user.id, rosterId: null, now: clock });
  await call('POST', `/api/orgs/${org.id}/invites/${rev.id}/revoke`, admin.tok);
  clock += 2 * DAY;
  try {
    for (const inv of [rev, exp, full]) {
      const before = accounts.getInvite(inv.id).use_count;
      const r = await call('POST', `/api/invites/${inv.code}/accept`, member.tok);
      assert.equal(r.status, 200, inv.id);
      assert.deepEqual(await r.json(), { orgId: org.id });
      assert.equal(accounts.getInvite(inv.id).use_count, before);
    }
  } finally { clock -= 2 * DAY; }
});

test('repo: 再判定が valid でも invite_valid(410)にせず、再試行して参加できる', { skip }, async () => {
  const { createAccountsRepo } = await import('../server/repos/accountsRepo.js');
  const { admin, org } = mkOrg();
  const inv = accounts.createInvite({ orgId: org.id, createdByUserId: admin.user.id, now: clock });
  const flaky = (failures) => {
    let left = failures;
    return new Proxy(db, {
      get(t, k) {
        const v = t[k];
        if (typeof v !== 'function') return v;
        if (k !== 'prepare') return v.bind(t);
        return (sql) => {
          const st = t.prepare(sql);
          if (!/UPDATE org_invites SET use_count/.test(sql) || left <= 0) return st;
          return { run: (...a) => { if (left > 0) { left -= 1; return { changes: 0 }; } return st.run(...a); }, all: (...a) => st.all(...a), get: (...a) => st.get(...a) };
        };
      },
    });
  };
  const u1 = mkUser();
  const r1 = createAccountsRepo({ db: flaky(1) }).acceptInvite({ code: inv.code, userId: u1.user.id, now: clock });
  assert.equal(r1.status, 'joined');
  assert.equal(accounts.getInvite(inv.id).use_count, 1);
  assert.equal(accounts.isMember(org.id, u1.user.id), true);
  // 2回続けて失敗しても 'valid' は返さず例外(参加も加算も残らない)
  const u2 = mkUser();
  assert.throws(() => createAccountsRepo({ db: flaky(2) }).acceptInvite({ code: inv.code, userId: u2.user.id, now: clock }));
  assert.equal(accounts.getInvite(inv.id).use_count, 1);
  assert.equal(accounts.isMember(org.id, u2.user.id), false);
});

test('accept: 同時に上限を超えて参加できない', { skip }, async () => {
  const { admin, org } = mkOrg();
  const inv = await mkInvite(org, admin, { maxUses: 2 });
  const users = Array.from({ length: 6 }, () => mkUser());
  const rs = await Promise.all(users.map((u) => call('POST', `/api/invites/${inv.code}/accept`, u.tok)));
  const codes = rs.map((r) => r.status).sort();
  assert.deepEqual(codes, [200, 200, 410, 410, 410, 410]);
  assert.equal(accounts.getInvite(inv.id).use_count, 2);
});

// ---------- 招待リンクからの登録・ログイン(本文の inviteCode で同時に参加)----------
const PW = 'password-123';
const register = (email, extra = {}) => call('POST', '/api/auth/register', null, {
  email, password: PW, name: '招待 太郎', affiliationText: 'テスト部', agreedAt: clock, ...extra,
});

test('register: inviteCode があれば登録と同時に参加(メール未確認でも)。応答に invite', { skip }, async () => {
  const { admin, org } = mkOrg();
  const inv = await mkInvite(org, admin);
  const r = await register(`reg-join${++seq}@example.test`, { inviteCode: inv.code });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.deepEqual(j.invite, { status: 'joined', orgId: org.id, orgName: 'テスト組織' });
  assert.equal(j.user.emailVerified, false);
  assert.equal(accounts.isMember(org.id, j.user.id), true);
  assert.equal(accounts.getInvite(inv.id).use_count, 1);
  const me = await (await call('GET', '/api/me', j.token)).json();
  assert.deepEqual(me.orgs.map((o) => o.id), [org.id]);
});

test('register: inviteCode が無ければ invite を載せず参加もしない。無効な招待でも登録は成功', { skip }, async () => {
  const { admin, org } = mkOrg();
  const plain = await (await register(`reg-plain${++seq}@example.test`)).json();
  assert.equal('invite' in plain, false);
  assert.equal(accounts.listMembershipsOfUser(plain.user.id).length, 0);
  const unknown = await register(`reg-unk${++seq}@example.test`, { inviteCode: 'nope' });
  assert.equal(unknown.status, 200);
  assert.deepEqual((await unknown.json()).invite, { status: 'not_found' });
  const rev = await mkInvite(org, admin);
  await call('POST', `/api/orgs/${org.id}/invites/${rev.id}/revoke`, admin.tok);
  const revoked = await (await register(`reg-rev${++seq}@example.test`, { inviteCode: rev.code })).json();
  assert.deepEqual(revoked.invite, { status: 'revoked' });
  assert.equal(accounts.isMember(org.id, revoked.user.id), false);
  const bad = await register(`reg-bad${++seq}@example.test`, { inviteCode: 123 });
  assert.equal(bad.status, 200);
  assert.deepEqual((await bad.json()).invite, { status: 'not_found' });
});

test('login: inviteCode があればログインと同時に参加。既参加は already で加算しない。パスワード違いは参加しない', { skip }, async () => {
  const { admin, org } = mkOrg();
  const inv = await mkInvite(org, admin);
  const email = `login-join${++seq}@example.test`;
  const reg = await (await register(email)).json();
  const wrong = await call('POST', '/api/auth/login', null, { email, password: 'wrong-pass', inviteCode: inv.code });
  assert.equal(wrong.status, 401);
  assert.equal(accounts.isMember(org.id, reg.user.id), false);
  const r = await call('POST', '/api/auth/login', null, { email, password: PW, inviteCode: inv.code });
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).invite, { status: 'joined', orgId: org.id, orgName: 'テスト組織' });
  assert.equal(accounts.isMember(org.id, reg.user.id), true);
  const again = await call('POST', '/api/auth/login', null, { email, password: PW, inviteCode: inv.code });
  assert.equal((await again.json()).invite.status, 'already');
  assert.equal(accounts.getInvite(inv.id).use_count, 1);
  const plain = await (await call('POST', '/api/auth/login', null, { email, password: PW })).json();
  assert.equal('invite' in plain, false);
});

test('repo: getOrCreateStandingInvite は無制限の有効な招待を使い回し、無ければ作る', { skip }, () => {
  const { admin, org } = mkOrg();
  const a = accounts.getOrCreateStandingInvite({ orgId: org.id, createdByUserId: admin.user.id, now: clock });
  const b = accounts.getOrCreateStandingInvite({ orgId: org.id, createdByUserId: admin.user.id, now: clock });
  assert.equal(a.id, b.id);
  assert.equal(a.expires_at, null);
  assert.equal(a.max_uses, null);
  accounts.revokeInvite(org.id, a.id, clock);
  const c = accounts.getOrCreateStandingInvite({ orgId: org.id, createdByUserId: admin.user.id, now: clock });
  assert.notEqual(c.id, a.id);
});

test('repo: 期限付き・回数付きの招待は常設として使い回さない', { skip }, async () => {
  const { admin, org } = mkOrg();
  const limited = await mkInvite(org, admin, { expiresInDays: 7 });
  const capped = await mkInvite(org, admin, { maxUses: 5 });
  const s = accounts.getOrCreateStandingInvite({ orgId: org.id, createdByUserId: admin.user.id, now: clock });
  assert.notEqual(s.code, limited.code);
  assert.notEqual(s.code, capped.code);
  assert.equal(s.expires_at, null);
  assert.equal(s.max_uses, null);
});

test('POST invite-link: 未認証 401・非メンバー 403・未知の組織 404', { skip }, async () => {
  const { org } = mkOrg();
  const outsider = mkUser();
  assert.equal((await call('POST', `/api/orgs/${org.id}/invite-link`)).status, 401);
  assert.equal((await call('POST', `/api/orgs/${org.id}/invite-link`, outsider.tok)).status, 403);
  assert.equal((await call('POST', '/api/orgs/o_nope/invite-link', outsider.tok)).status, 404);
});

test('POST invite-link: 一般メンバーも取れ、全員が同じ {code,url}。作成者は最初に呼んだ部員', { skip }, async () => {
  const { admin, org } = mkOrg();
  const member = mkUser();
  accounts.linkMember({ orgId: org.id, userId: member.user.id, rosterId: null, now: clock });
  const r1 = await call('POST', `/api/orgs/${org.id}/invite-link`, member.tok);
  const r2 = await call('POST', `/api/orgs/${org.id}/invite-link`, admin.tok);
  assert.equal(r1.status, 200);
  const j1 = await r1.json(); const j2 = await r2.json();
  assert.deepEqual(Object.keys(j1).sort(), ['code', 'url']);
  assert.equal(j1.code, j2.code);
  assert.equal(j1.url, `https://example.test/?invite=${encodeURIComponent(j1.code)}`);
  assert.equal(accounts.listActiveInvites(org.id, clock).length, 1);
  assert.equal(accounts.getInviteByCode(j1.code).created_by_user_id, member.user.id);
});

test('POST invite-link: 取ったリンクで登録すると組織に入れる', { skip }, async () => {
  const { org } = mkOrg();
  const member = mkUser();
  accounts.linkMember({ orgId: org.id, userId: member.user.id, rosterId: null, now: clock });
  const { code } = await (await call('POST', `/api/orgs/${org.id}/invite-link`, member.tok)).json();
  const j = await (await register(`link-join${++seq}@example.test`, { inviteCode: code })).json();
  assert.deepEqual(j.invite, { status: 'joined', orgId: org.id, orgName: 'テスト組織' });
});

test('POST invite-link: 管理者が発行した最新の無期限・無制限の招待をそのまま返す', { skip }, async () => {
  const { admin, org } = mkOrg();
  const member = mkUser();
  accounts.linkMember({ orgId: org.id, userId: member.user.id, rosterId: null, now: clock });
  const issued = await mkInvite(org, admin);
  const j = await (await call('POST', `/api/orgs/${org.id}/invite-link`, member.tok)).json();
  assert.equal(j.code, issued.code);
});

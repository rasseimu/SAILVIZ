// test/shares-domain.test.js — 練習日の共有リンク(016)の入力検証と、読める人の規則(純関数)。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateShareCreate, validateShareOpen, SHARE_PERMISSIONS } from '../server/domain/shares.js';
import { shareScopeFor, shareUsable, readableViaShare } from '../server/domain/comments.js';
import { anonymous, user, legacySharedPrincipal } from '../server/domain/policy.js';

const ok = (r) => { assert.equal(r.ok, true, JSON.stringify(r)); return r.value; };
const ng = (r) => { assert.equal(r.ok, false); assert.equal(typeof r.message, 'string'); assert.ok(r.message.length > 0); };

// ---- 入力の検証 ----

test('validateShareCreate: practiceDayId は文字列、permission は view・comment', () => {
  assert.deepEqual(SHARE_PERMISSIONS, ['view', 'comment']);
  assert.deepEqual(ok(validateShareCreate({ practiceDayId: 'pd_1', permission: 'view' })), { practiceDayId: 'pd_1', permission: 'view' });
  assert.deepEqual(ok(validateShareCreate({ practiceDayId: 'pd_1', permission: 'comment' })), { practiceDayId: 'pd_1', permission: 'comment' });
  for (const p of [undefined, null, '', 'edit', 'VIEW', 1, ['view']]) ng(validateShareCreate({ practiceDayId: 'pd_1', permission: p }));
  for (const id of [undefined, null, '', 5, ['x'], 'x'.repeat(201)]) ng(validateShareCreate({ practiceDayId: id, permission: 'view' }));
  for (const b of [null, undefined, [], 'x', 5]) ng(validateShareCreate(b));
});

test('validateShareOpen: token は 1〜200 字の文字列(合っているかは見ない)', () => {
  assert.deepEqual(ok(validateShareOpen({ token: 'Xk3f9a2' })), { token: 'Xk3f9a2' });
  for (const t of [undefined, null, '', 5, ['a'], {}, 'x'.repeat(201)]) ng(validateShareOpen({ token: t }));
  for (const b of [null, undefined, [], 'x', 5]) ng(validateShareOpen(b));
});

// ---- 作れる人と scope ----

const orgDay = { id: 'pd_1', org_id: 'org_1', owner_user_id: null };
const myDay = { id: 'pd_2', org_id: null, owner_user_id: 'u_me' };

test('shareScopeFor: 組織の練習日は、管理者が team・部員が own・部員でなければ作れない', () => {
  const member = user('u_m', ['org_1'], 'org_1');
  assert.equal(shareScopeFor(member, orgDay, { isOrgAdmin: true }), 'team');
  assert.equal(shareScopeFor(member, orgDay, { isOrgAdmin: false }), 'own');
  assert.equal(shareScopeFor(member, orgDay), 'own');
  const outsider = user('u_o', ['org_2'], 'org_2');
  assert.equal(shareScopeFor(outsider, orgDay, { isOrgAdmin: true }), null); // 管理者の印があっても、その組織の部員でなければ不可
  assert.equal(shareScopeFor(user('u_x', [], null), orgDay), null);
});

test('shareScopeFor: 個人の練習日は持ち主だけ(scope は常に own)。未ログイン・共有ログイン・所属外ヘッダは不可', () => {
  assert.equal(shareScopeFor(user('u_me', [], null), myDay, { isOrgAdmin: true }), 'own');
  assert.equal(shareScopeFor(user('u_other', [], null), myDay), null);
  for (const s of [null, undefined, anonymous(), legacySharedPrincipal({ orgId: 'org_1', canWrite: true })]) {
    assert.equal(shareScopeFor(s, orgDay, { isOrgAdmin: true }), null);
    assert.equal(shareScopeFor(s, myDay), null);
  }
  assert.equal(shareScopeFor({ ...user('u_m', ['org_1'], null), orgForbidden: true }, orgDay), null);
  assert.equal(shareScopeFor(user('u_m', ['org_1'], 'org_1'), null), null);
});

// ---- 今も効くか(作った人が、そのリンクの約束を守れるか) ----

const share = (over = {}) => ({
  id: 'sh_1', practiceDayId: 'pd_1', createdByUserId: 'u_c', scope: 'own', permission: 'view', revokedAt: null, ...over,
});
const creator = (over = {}) => ({ active: true, isMember: true, isAdmin: false, ...over });

test('shareUsable: 作った人が退会・退部したら効かない。team は今も管理者のときだけ', () => {
  assert.equal(shareUsable(share(), orgDay, creator()), true);
  assert.equal(shareUsable(share(), orgDay, creator({ active: false })), false); // 退会
  assert.equal(shareUsable(share(), orgDay, creator({ isMember: false })), false); // 退部
  assert.equal(shareUsable(share({ scope: 'team' }), orgDay, creator({ isAdmin: true })), true);
  assert.equal(shareUsable(share({ scope: 'team' }), orgDay, creator({ isAdmin: false })), false); // 管理者でなくなった
  assert.equal(shareUsable(share(), null, creator()), false); // 練習日が無い
  assert.equal(shareUsable(null, orgDay, creator()), false);
  assert.equal(shareUsable(share(), orgDay, null), false);
});

test('shareUsable: 停止(revokedAt)は見ない(開いた人は読み続ける)。個人の練習日は持ち主が作った own だけ', () => {
  assert.equal(shareUsable(share({ revokedAt: 5 }), orgDay, creator()), true);
  const mine = share({ practiceDayId: 'pd_2', createdByUserId: 'u_me' });
  assert.equal(shareUsable(mine, myDay, creator({ isMember: false })), true);
  assert.equal(shareUsable({ ...mine, createdByUserId: 'u_other' }, myDay, creator({ isMember: false })), false); // 持ち主でない人のリンク
  assert.equal(shareUsable({ ...mine, scope: 'team' }, myDay, creator({ isMember: false, isAdmin: true })), false);
});

// ---- 共有で読めるもの ----

const sess = (id, owner, visibility, over = {}) => ({
  row: { id, owner_user_id: owner, visibility, status: 'finalized', org_id: 'org_1', ...over }, target: {},
});
const vid = (id, uploader, status = 'ready') => ({ id, uploaderUserId: uploader, status, orgId: 'org_1' });
const parts = () => ({
  day: orgDay,
  sessions: [
    sess('s_c_priv', 'u_c', 'private'), sess('s_c_org', 'u_c', 'org'),
    sess('s_o_priv', 'u_o', 'private'), sess('s_o_org', 'u_o', 'org'), sess('s_o_pub', 'u_o', 'public'),
    sess('s_o_recv', 'u_o', 'org', { status: 'receiving' }),
  ],
  reflections: [],
  videos: [
    vid('v_c', 'u_c'), vid('v_o', 'u_o'), vid('v_o_arch', 'u_o', 'archived'), vid('v_o_up', 'u_o', 'uploading'), vid('v_c_fail', 'u_c', 'failed'),
  ],
});
const grantee = user('u_g', [], null);
const ids = (rows) => rows.map((r) => r.id).sort();

test('readableViaShare: team は org・public の記録と、その日の再生できる動画すべて(private・確定前・アップロード中・失敗は出さない)', () => {
  const v = readableViaShare(grantee, share({ scope: 'team', permission: 'comment' }), parts(), { grant: true, creator: creator({ isAdmin: true }) });
  assert.deepEqual(ids(v.sessions), ['s_c_org', 's_o_org', 's_o_pub']);
  assert.deepEqual(ids(v.videos), ['v_c', 'v_o', 'v_o_arch']);
  assert.equal(v.scope, 'team');
  assert.equal(v.permission, 'comment');
  assert.equal(v.canComment, true);
  assert.equal(v.day, orgDay);
});

test('readableViaShare: own は作った人の記録(private も)と、作った人が上げた動画だけ。ほかの人の記録・動画は出さない', () => {
  const v = readableViaShare(grantee, share({ scope: 'own' }), parts(), { grant: true, creator: creator() });
  assert.deepEqual(ids(v.sessions), ['s_c_org', 's_c_priv']);
  assert.deepEqual(ids(v.videos), ['v_c']);
  assert.equal(v.canComment, false);
});

test('readableViaShare: 開いていない人・ログインしていない人・共有ログインは読めない', () => {
  const s = share({ scope: 'team' });
  const c = creator({ isAdmin: true });
  assert.equal(readableViaShare(grantee, s, parts(), { grant: false, creator: c }), null);
  assert.equal(readableViaShare(grantee, s, parts(), { creator: c }), null);
  for (const subj of [null, undefined, anonymous(), legacySharedPrincipal({ orgId: 'org_1', canWrite: true }), { ...grantee, orgForbidden: true }]) {
    assert.equal(readableViaShare(subj, s, parts(), { grant: true, creator: c }), null);
  }
});

test('readableViaShare: 作った人が退部・退会・管理者でなくなったら、開いた人にも読めない。停止していても開いた人は読める', () => {
  const t = share({ scope: 'team' });
  assert.equal(readableViaShare(grantee, t, parts(), { grant: true, creator: creator({ isAdmin: true, isMember: false }) }), null);
  assert.equal(readableViaShare(grantee, t, parts(), { grant: true, creator: creator({ isAdmin: true, active: false }) }), null);
  assert.equal(readableViaShare(grantee, t, parts(), { grant: true, creator: creator({ isAdmin: false }) }), null);
  assert.notEqual(readableViaShare(grantee, { ...t, revokedAt: 99 }, parts(), { grant: true, creator: creator({ isAdmin: true }) }), null);
});

test('readableViaShare: 別の練習日のリンク・練習日の無い部品では読めない', () => {
  const s = share({ practiceDayId: 'pd_other' });
  assert.equal(readableViaShare(grantee, s, parts(), { grant: true, creator: creator() }), null);
  assert.equal(readableViaShare(grantee, share(), { ...parts(), day: null }, { grant: true, creator: creator() }), null);
});

test('readableViaShare: 個人の練習日は own だけ。動画は無い', () => {
  const p = { day: myDay, sessions: [sess('s_me', 'u_me', 'private', { org_id: null }), sess('s_x', 'u_x', 'public', { org_id: null })], reflections: [], videos: [] };
  const s = share({ practiceDayId: 'pd_2', createdByUserId: 'u_me', scope: 'own' });
  const v = readableViaShare(grantee, s, p, { grant: true, creator: creator({ isMember: false }) });
  assert.deepEqual(ids(v.sessions), ['s_me']);
  assert.deepEqual(v.videos, []);
});

test('readableViaShare: 練習日のコメントは、own では作った人と本人の分だけ(dayCommentAuthorIds)。team・部員・個人の練習日の持ち主には絞らない(null)', () => {
  const c = { grant: true, creator: creator({ isAdmin: true }) };
  assert.deepEqual(readableViaShare(grantee, share({ scope: 'own' }), parts(), c).dayCommentAuthorIds, ['u_c', 'u_g']);
  assert.equal(readableViaShare(grantee, share({ scope: 'team' }), parts(), c).dayCommentAuthorIds, null);
  const member = user('u_m', ['org_1'], 'org_1');
  assert.equal(readableViaShare(member, share({ scope: 'own' }), parts(), c).dayCommentAuthorIds, null);

  const p = { day: myDay, sessions: [], reflections: [], videos: [] };
  const s = share({ practiceDayId: 'pd_2', createdByUserId: 'u_me', scope: 'own' });
  const by = { grant: true, creator: creator({ isMember: false }) };
  assert.deepEqual(readableViaShare(grantee, s, p, by).dayCommentAuthorIds, ['u_me', 'u_g']);
  assert.equal(readableViaShare(user('u_me', [], null), s, p, by).dayCommentAuthorIds, null);
});

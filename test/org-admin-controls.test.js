// test/org-admin-controls.test.js — 組織の管理者の権限: 部員の記録の削除(DELETE /api/sessions/:id)と、部員の除籍(DELETE /api/orgs/:orgId/members/:userId)。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, clock, T0 } from './helpers/apiHarness.js';
import { hashPassword } from '../server/domain/password.js';

const DATE = '2026-10-26';
const orgH = (o) => ({ 'x-sailviz-org': o.id });
const count = (h, table, col, id) => Number(h.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} = ?`).get(id).n);
const errCode = async (r) => (await r.json()).error.code;

// a が管理者、b・c が部員。x はほかの組織(ox)の管理者。
const setup = async () => {
  const h = await startApi();
  const a = h.mkUser(); const b = h.mkUser(); const c = h.mkUser(); const x = h.mkUser();
  const org = h.mkOrg(a, b, c);
  const ox = h.mkOrg(x);
  return { h, a, b, c, x, org, ox, hd: orgH(org) };
};

// ---- DELETE /api/sessions/:id ----

test('DELETE /api/sessions/:id: 組織の管理者は、部員の記録(公開範囲を問わず・safety も)を消せて 204。部員の分も、残りの記録・コメントは壊れない', { skip }, async () => {
  const { h, a, b, c, org, hd } = await setup();
  try {
    const orgRec = await h.recordFull(b, { visibility: 'org', boatNo: '1111' }, hd);
    const privRec = await h.recordFull(b, { visibility: 'private', boatNo: '2222' }, hd, T0 + 86_400_000);
    const safety = await h.recordFull(b, { role: 'safety', boatNo: '' }, hd, T0 + 2 * 86_400_000);
    const keep = await h.recordFull(c, { visibility: 'org', boatNo: '3333' }, hd);
    for (const r of [orgRec, privRec, safety, keep]) assert.equal(h.sessions.get(r.s.id).org_id, org.id);
    assert.equal(h.sessions.get(safety.s.id).role, 'safety');
    // 記録についたコメントも一緒に消える(本人が消すのと同じ)
    assert.equal((await h.call('POST', '/api/comments', a.tok, { targetType: 'session', targetId: orgRec.s.id, text: 'ナイス' }, hd)).status, 201);
    assert.equal(count(h, 'comments', 'target_id', orgRec.s.id), 1);

    for (const r of [orgRec, privRec, safety]) {
      const res = await h.call('DELETE', `/api/sessions/${r.s.id}`, a.tok, undefined, hd);
      assert.equal(res.status, 204, r.s.id);
      assert.equal(await res.text(), '');
      assert.equal(h.sessions.get(r.s.id), null);
      assert.equal(count(h, 'chunks', 'session_id', r.s.id), 0);
      assert.equal(count(h, 'tracks', 'session_id', r.s.id), 0);
      assert.equal((await h.call('GET', `/api/sessions/${r.s.id}`, b.tok, undefined, hd)).status, 404);
    }
    assert.equal(count(h, 'comments', 'target_id', orgRec.s.id), 0);
    // ほかの部員の記録は残り、b のアカウントも残る
    assert.ok(h.sessions.get(keep.s.id));
    assert.ok(h.accounts.getUser(b.user.id));
    assert.deepEqual((await (await h.call('GET', `/api/orgs/${org.id}/practice/${DATE}/sessions`, c.tok, undefined, hd)).json()).map((s) => s.id), [keep.s.id]);
    // 消した記録の再送は 404
    assert.equal((await h.call('DELETE', `/api/sessions/${orgRec.s.id}`, a.tok, undefined, hd)).status, 404);
  } finally { await h.close(); }
});

test('DELETE /api/sessions/:id: 部員は他人の記録を消せない(読める記録は 403、読めない記録は存在を明かさず 404)。何も消えない', { skip }, async () => {
  const { h, b, c, hd } = await setup();
  try {
    const orgRec = await h.recordFull(b, { visibility: 'org' }, hd);
    const privRec = await h.recordFull(b, { visibility: 'private' }, hd, T0 + 86_400_000);
    const r1 = await h.call('DELETE', `/api/sessions/${orgRec.s.id}`, c.tok, undefined, hd);
    assert.equal(r1.status, 403);
    assert.equal(await errCode(r1), 'forbidden');
    assert.equal((await h.call('DELETE', `/api/sessions/${privRec.s.id}`, c.tok, undefined, hd)).status, 404);
    assert.equal((await h.call('DELETE', `/api/sessions/${orgRec.s.id}`)).status, 401);
    for (const r of [orgRec, privRec]) {
      assert.ok(h.sessions.get(r.s.id));
      assert.equal(count(h, 'chunks', 'session_id', r.s.id), 2);
    }
    // 本人は今までどおり消せる
    assert.equal((await h.call('DELETE', `/api/sessions/${orgRec.s.id}`, b.tok, undefined, hd)).status, 204);
  } finally { await h.close(); }
});

test('DELETE /api/sessions/:id: ほかの組織の管理者・組織の無い記録の相手は消せない(読めれば 403、読めなければ 404)', { skip }, async () => {
  const { h, a, x, org, ox, b, hd } = await setup();
  try {
    const orgRec = await h.recordFull(b, { visibility: 'org' }, hd);
    const pubRec = await h.recordFull(b, { visibility: 'public' }, hd, T0 + 86_400_000);
    // ほかの組織の管理者 x(自分の組織 ox が表示中)。org の記録は読めないので 404、全体公開の記録は読めるので 403
    assert.equal((await h.call('DELETE', `/api/sessions/${orgRec.s.id}`, x.tok)).status, 404);
    assert.equal((await h.call('DELETE', `/api/sessions/${orgRec.s.id}`, x.tok, undefined, orgH(ox))).status, 404);
    const r = await h.call('DELETE', `/api/sessions/${pubRec.s.id}`, x.tok, undefined, orgH(ox));
    assert.equal(r.status, 403);
    assert.equal(await errCode(r), 'forbidden');
    // 所属していない組織のヘッダを付けても、管理者になれない
    assert.equal((await h.call('DELETE', `/api/sessions/${pubRec.s.id}`, x.tok, undefined, hd)).status, 403);
    // 組織の無い記録(org_id が無い)は、どの組織の管理者も消せない
    const solo = h.mkUser();
    const soloPub = await h.recordFull(solo, { visibility: 'public' });
    const soloPriv = await h.recordFull(solo, { visibility: 'private' }, {}, T0 + 86_400_000);
    for (const rec of [soloPub, soloPriv]) assert.equal(h.sessions.get(rec.s.id).org_id, null);
    assert.equal((await h.call('DELETE', `/api/sessions/${soloPub.s.id}`, a.tok)).status, 403);
    assert.equal((await h.call('DELETE', `/api/sessions/${soloPriv.s.id}`, a.tok)).status, 404);
    for (const rec of [orgRec, pubRec, soloPub, soloPriv]) assert.ok(h.sessions.get(rec.s.id), rec.s.id);
    // 無い記録は 404
    assert.equal((await h.call('DELETE', '/api/sessions/no_such_session', a.tok, undefined, hd)).status, 404);
    assert.ok(org);
  } finally { await h.close(); }
});

test('DELETE /api/sessions/:id: 以前のデータから引き継いだ記録は、部員の持ち主は消せず、組織の管理者は消せる。管理者でなくなれば消せない', { skip }, async () => {
  const { h, a, b, c, org, hd } = await setup();
  try {
    const legacy = await h.recordFull(b, { visibility: 'org' }, hd);
    h.db.prepare('UPDATE rec_sessions SET created_by_user_id = NULL WHERE id = ?').run(legacy.s.id);
    assert.equal((await h.call('DELETE', `/api/sessions/${legacy.s.id}`, b.tok, undefined, hd)).status, 403);
    assert.ok(h.sessions.get(legacy.s.id));
    assert.equal((await h.call('DELETE', `/api/sessions/${legacy.s.id}`, a.tok, undefined, hd)).status, 204);
    // 持ち主のいない旧記録(owner_user_id が無い)も、組織の管理者なら消せる。部員は 404
    const orphan = await h.recordFull(b, { visibility: 'org' }, hd, T0 + 86_400_000);
    h.db.prepare('UPDATE rec_sessions SET owner_user_id = NULL, created_by_user_id = NULL WHERE id = ?').run(orphan.s.id);
    assert.equal((await h.call('DELETE', `/api/sessions/${orphan.s.id}`, c.tok, undefined, hd)).status, 403);
    assert.equal((await h.call('DELETE', `/api/sessions/${orphan.s.id}`, a.tok, undefined, hd)).status, 204);
    assert.ok(org);
  } finally { await h.close(); }
});

// ---- DELETE /api/orgs/:orgId/members/:userId ----

test('除籍: 管理者が部員を外すと 204。org_members の行だけが消え、アカウント・記録・動画・コメントは残る', { skip }, async () => {
  const { h, a, b, c, org, hd } = await setup();
  try {
    const rec = await h.recordFull(b, { visibility: 'org' }, hd);
    h.videos.create({
      id: 'vid_b', orgId: org.id, practiceDate: DATE, uploaderUserId: b.user.id, originalName: 'IMG_0001.MOV',
      recordedAt: T0 + 600_000, durationS: 120, sizeBytes: 1000, status: 'ready',
    });
    assert.equal((await h.call('POST', '/api/comments', b.tok, { targetType: 'session', targetId: rec.s.id, text: 'メモ' }, hd)).status, 201);

    const r = await h.call('DELETE', `/api/orgs/${org.id}/members/${b.user.id}`, a.tok);
    assert.equal(r.status, 204);
    assert.equal(await r.text(), '');
    assert.equal(h.accounts.isMember(org.id, b.user.id), false);
    assert.deepEqual(h.accounts.listMembers(org.id).map((m) => m.user_id).sort(), [a.user.id, c.user.id].sort());
    assert.equal((await (await h.call('GET', `/api/orgs/${org.id}/members`, a.tok)).json()).some((m) => m.userId === b.user.id), false);
    // 消えないもの
    assert.equal(h.accounts.getUser(b.user.id).deleted_at ?? null, null);
    assert.ok(h.sessions.get(rec.s.id));
    assert.equal(count(h, 'videos', 'id', 'vid_b'), 1);
    assert.equal(count(h, 'comments', 'target_id', rec.s.id), 1);
    // もう一度は、部員ではないので 404
    assert.equal((await h.call('DELETE', `/api/orgs/${org.id}/members/${b.user.id}`, a.tok)).status, 404);
    // ほかの部員は残る
    assert.equal(h.accounts.isMember(org.id, c.user.id), true);
  } finally { await h.close(); }
});

test('除籍: 外された人は、その組織の練習日・部員の一覧が読めなくなる。部員だった組織のヘッダも通らない', { skip }, async () => {
  const { h, a, b, c, org, hd } = await setup();
  try {
    await h.recordFull(c, { visibility: 'org' }, hd);
    const read = async (u) => (await h.call('GET', `/api/orgs/${org.id}/practice/${DATE}/sessions`, u.tok, undefined, hd)).status;
    assert.equal(await read(b), 200);
    assert.equal((await h.call('DELETE', `/api/orgs/${org.id}/members/${b.user.id}`, a.tok)).status, 204);
    assert.equal(await read(b), 404);
    assert.equal((await h.call('GET', `/api/orgs/${org.id}/members`, b.tok)).status, 403);
    const days = await h.call('GET', '/api/practice-days?scope=org', b.tok, undefined, hd);
    assert.equal(days.status, 403);
    assert.equal(await errCode(days), 'org_forbidden');
    assert.equal(await read(c), 200); // ほかの部員は今までどおり
  } finally { await h.close(); }
});

test('除籍: 管理者だけ。部員・組織の外の人は 403、未ログインは 401、無い組織は 404。何も消えない', { skip }, async () => {
  const { h, a, b, c, x, org, hd } = await setup();
  try {
    const del = (tok, orgId, userId) => h.call('DELETE', `/api/orgs/${orgId}/members/${userId}`, tok, undefined, hd);
    assert.equal((await del(null, org.id, c.user.id)).status, 401);
    const r = await del(b.tok, org.id, c.user.id); // 部員
    assert.equal(r.status, 403);
    assert.equal(await errCode(r), 'forbidden');
    assert.equal((await del(x.tok, org.id, c.user.id)).status, 403); // ほかの組織の管理者
    assert.equal((await del(b.tok, org.id, b.user.id)).status, 403); // 部員が自分を外すのも、この API ではできない
    assert.equal((await del(a.tok, 'o_none', c.user.id)).status, 404);
    assert.deepEqual(h.accounts.listMembers(org.id).map((m) => m.user_id).sort(), [a.user.id, b.user.id, c.user.id].sort());
  } finally { await h.close(); }
});

test('除籍: 自分自身・ほかの管理者は 422 invalid_input。部員でない userId(無い人・ほかの組織の人)は 404。何も消えない', { skip }, async () => {
  const { h, a, b, c, x, org } = await setup();
  try {
    h.accounts.addOrgAdmin(org.id, c.user.id); // c も管理者
    const del = (tok, userId) => h.call('DELETE', `/api/orgs/${org.id}/members/${encodeURIComponent(userId)}`, tok);
    for (const userId of [a.user.id, c.user.id]) { // 自分自身・ほかの管理者
      const r = await del(a.tok, userId);
      assert.equal(r.status, 422, userId);
      assert.equal(await errCode(r), 'invalid_input');
    }
    for (const userId of [x.user.id, 'u_no_such_user', 'a b/c']) assert.equal((await del(a.tok, userId)).status, 404, userId);
    assert.equal((await h.call('DELETE', `/api/orgs/${org.id}/members/%E0%A4%A`, a.tok)).status, 404); // 壊れた % エスケープ
    assert.deepEqual(h.accounts.listMembers(org.id).map((m) => m.user_id).sort(), [a.user.id, b.user.id, c.user.id].sort());
    assert.deepEqual(h.accounts.listOrgAdmins(org.id).sort(), [a.user.id, c.user.id].sort());
    // 管理者でなければ外せる(管理者の役目を外した後)
    assert.equal((await del(a.tok, b.user.id)).status, 204);
  } finally { await h.close(); }
});

test('除籍: 名簿の結び付き(roster_id)も一緒に消え、名簿の行は残る。新しい招待リンクで入り直すと、名簿に結び付かない部員になる', { skip }, async () => {
  const { h, a, b, org } = await setup();
  try {
    const email = 'roster-b@example.test';
    h.accounts.replaceRoster(org.id, [{ name: '名簿の乙', email, legacyName: null }], 10);
    const row = h.accounts.listRoster(org.id)[0];
    h.accounts.linkMember({ orgId: org.id, userId: b.user.id, rosterId: row.id, now: 10 });
    assert.equal(h.accounts.listMembers(org.id).find((m) => m.user_id === b.user.id).roster_id, row.id);
    const before = h.accounts.createInvite({ orgId: org.id, createdByUserId: a.user.id, expiresAt: null, maxUses: null, now: 15 });

    assert.equal((await h.call('DELETE', `/api/orgs/${org.id}/members/${b.user.id}`, a.tok)).status, 204);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM org_members WHERE org_id = ? AND user_id = ?').get(org.id, b.user.id).n, 0);
    assert.equal(h.accounts.listRoster(org.id).length, 1, '名簿の行は組織のもので、残す');
    const gotRoster = await (await h.call('GET', `/api/orgs/${org.id}/roster`, a.tok)).json();
    assert.equal(gotRoster[0].linkedUserId, null);

    // 除籍の前に配った招待リンクは失効していて、入り直せない
    assert.equal((await h.call('POST', `/api/invites/${encodeURIComponent(before.code)}/accept`, b.tok)).status, 410);
    assert.equal(h.accounts.isMember(org.id, b.user.id), false);
    // 除籍のあとに作った招待リンクでは入り直せる。名簿には結び付かない
    const inv = h.accounts.createInvite({ orgId: org.id, createdByUserId: a.user.id, expiresAt: null, maxUses: null, now: 20 });
    assert.equal((await h.call('POST', `/api/invites/${encodeURIComponent(inv.code)}/accept`, b.tok)).status, 200);
    const back = h.accounts.listMembers(org.id).find((m) => m.user_id === b.user.id);
    assert.ok(back);
    assert.equal(back.roster_id, null);
  } finally { await h.close(); }
});

test('除籍: その組織の有効な招待がすべて失効する(常設・期限つき)。外された人は古いリンクでもログイン時の inviteCode でも戻れない', { skip }, async () => {
  const { h, a, b, org, ox } = await setup();
  try {
    const password = 'dummy-pass-word';
    h.accounts.updateUser(b.user.id, { passwordHash: await hashPassword(password, { N: 1024, r: 8, p: 3, keyLen: 32, saltLen: 16 }) });
    const link = async (tok, orgId) => (await (await h.call('POST', `/api/orgs/${orgId}/invite-link`, tok)).json()).code;
    const old = await link(b.tok, org.id);
    const limited = (await (await h.call('POST', `/api/orgs/${org.id}/invites`, a.tok, { expiresInDays: 7, maxUses: 5 })).json()).code;
    const other = h.accounts.createInvite({ orgId: ox.id, createdByUserId: null, expiresAt: null, maxUses: null, now: clock });

    assert.equal((await h.call('DELETE', `/api/orgs/${org.id}/members/${b.user.id}`, a.tok)).status, 204);

    for (const code of [old, limited]) {
      const r = await h.call('POST', `/api/invites/${code}/accept`, b.tok);
      assert.equal(r.status, 410);
      assert.equal(await errCode(r), 'invite_revoked');
    }
    const login = await h.call('POST', '/api/auth/login', null, { email: b.user.email, password, inviteCode: old });
    assert.equal(login.status, 200);
    assert.equal((await login.json()).invite.status, 'revoked');
    assert.equal(h.accounts.isMember(org.id, b.user.id), false);
    // 新しいリンクは別のコードで、別の人は入れる
    const fresh = await link(a.tok, org.id);
    assert.notEqual(fresh, old);
    const newcomer = h.mkUser();
    assert.equal((await h.call('POST', `/api/invites/${fresh}/accept`, newcomer.tok)).status, 200);
    assert.equal(h.accounts.isMember(org.id, newcomer.user.id), true);
    // ほかの組織の招待は有効のまま
    assert.equal(h.accounts.getInvite(other.id).revoked_at, null);
    assert.deepEqual(h.accounts.listActiveInvites(ox.id, clock).map((i) => i.id), [other.id]);
  } finally { await h.close(); }
});

test('除籍: 422・404 で終わるときは招待に触れない', { skip }, async () => {
  const { h, a, b, c, x, org } = await setup();
  try {
    h.accounts.addOrgAdmin(org.id, c.user.id);
    const inv = h.accounts.createInvite({ orgId: org.id, createdByUserId: a.user.id, expiresAt: null, maxUses: null, now: clock });
    const del = async (tok, userId) => (await h.call('DELETE', `/api/orgs/${org.id}/members/${userId}`, tok)).status;
    assert.equal(await del(a.tok, a.user.id), 422);
    assert.equal(await del(a.tok, c.user.id), 422);
    assert.equal(await del(a.tok, x.user.id), 404);
    assert.equal(await del(b.tok, c.user.id), 403);
    assert.equal(h.accounts.getInvite(inv.id).revoked_at, null);
  } finally { await h.close(); }
});

test('repo: revokeActiveInvites はその組織の有効な招待だけを失効させる', { skip }, async () => {
  const { h, org, ox } = await setup();
  try {
    const mk = (orgId, extra = {}) => h.accounts.createInvite({ orgId, createdByUserId: null, expiresAt: null, maxUses: null, now: 1, ...extra });
    const standing = mk(org.id);
    const expiring = mk(org.id, { expiresAt: clock + 1000 });
    const expired = mk(org.id, { expiresAt: clock - 1 });
    const other = mk(ox.id);
    assert.equal(h.accounts.revokeActiveInvites(org.id, clock), 2);
    for (const inv of [standing, expiring]) assert.equal(h.accounts.getInvite(inv.id).revoked_at, clock);
    for (const inv of [expired, other]) assert.equal(h.accounts.getInvite(inv.id).revoked_at, null); // 期限切れは期限切れのまま
    assert.equal(h.accounts.revokeActiveInvites(org.id, clock), 0);
  } finally { await h.close(); }
});

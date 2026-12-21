// test/shares-api.test.js — 練習日の共有リンク(/api/shares・/api/shared-practice。016): 作成・停止・開く・共有された練習の読み書きと、読める人の規則。合成データのみ。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, T0 } from './helpers/apiHarness.js';

const BASE = 'https://sailviz.example.test';
const CREW_SECRET = '秘密の乗員';
const R2 = { accountId: 'acc', bucket: 'bkt', accessKeyId: 'AK', secretAccessKey: 'SK' };
const DRIVE_BYTES = Buffer.from(Array.from({ length: 300 }, (_, i) => i % 256));
let h;
before(async () => {
  if (skip) return;
  const driveFetch = async (url) => {
    if (new URL(url).host === 'oauth2.googleapis.com') return new Response(JSON.stringify({ access_token: 'T', expires_in: 3600 }));
    return new Response(DRIVE_BYTES, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '300', 'accept-ranges': 'bytes' } });
  };
  h = await startApi({
    baseUrl: BASE,
    r2: { ...R2, fetch: async () => new Response('', { status: 500 }) },
    drive: { clientId: 'c', clientSecret: 's', refreshToken: 'r', fetch: driveFetch },
  });
});
after(async () => { if (h) await h.close(); });

const orgH = (org) => ({ 'x-sailviz-org': org.id });
const api = (method, p, u, body, headers) => h.call(method, p, u?.tok, body, headers);
const json = async (r, status) => { assert.equal(r.status, status, `status ${r.status} ${await r.clone().text()}`); return r.json(); };
const ids = (rows) => rows.map((r) => r.id).sort();

const mkShare = async (u, practiceDayId, permission = 'view') => json(await api('POST', '/api/shares', u, { practiceDayId, permission }), 201);
const openShare = (u, token) => api('POST', '/api/shares/open', u, { token });
const detail = (u, shareId) => api('GET', `/api/shared-practice/${shareId}`, u);
const comment = (u, shareId, body) => api('POST', `/api/shared-practice/${shareId}/comments`, u, body);
// リンクを作り、g が開き、共有された練習の 1 件を { shareId, share } で返す。
const shareTo = async (creator, g, pdId, permission = 'view') => {
  const share = await mkShare(creator, pdId, permission);
  const opened = await json(await openShare(g, share.token), 200);
  return { shareId: opened.shareId, share };
};

let vseq = 0;
const mkVideo = (org, uploader, over = {}) => {
  vseq += 1;
  return h.videos.create({
    id: `shv_${vseq}`, orgId: org.id, practiceDate: '2026-10-26', uploaderUserId: uploader.user.id, originalName: `v${vseq}.mov`,
    recordedAt: T0 + vseq * 1000, durationS: 60, sizeBytes: 100, storage: 'r2', r2Key: `videos/${org.id}/v${vseq}.mp4`, status: 'ready', createdAt: 0, ...over,
  });
};
const crewOf = (u) => [{ role: 'helm', userId: u.user.id, name: CREW_SECRET }];

// 組織(a が管理者、b が部員)の 1 日: a の private・org、b の private・org・public。動画は a・b それぞれと、b の archived・uploading。
// g・g2 は組織の外のログインアカウント(リンクを開く人)。
async function scene() {
  const a = h.mkUser(); const b = h.mkUser(); const g = h.mkUser(); const g2 = h.mkUser();
  const org = h.mkOrg(a, b);
  const rec = (u, visibility, boatNo, dt) => h.recordFull(u, { visibility, boatNo, crew: crewOf(u) }, orgH(org), T0 + dt);
  const aPriv = await rec(a, 'private', '1111', 0);
  const aOrg = await rec(a, 'org', '1112', 600_000);
  const bPriv = await rec(b, 'private', '2222', 1_200_000);
  const bOrg = await rec(b, 'org', '2223', 1_800_000);
  const bPub = await rec(b, 'public', '2224', 2_400_000);
  const pdId = aPriv.fin.attachedTo.id;
  for (const r of [aOrg, bPriv, bOrg, bPub]) assert.equal(r.fin.attachedTo.id, pdId);
  const vA = mkVideo(org, a);
  const vB = mkVideo(org, b, { targetSessionId: bPriv.s.id, alsoInShot: [bOrg.s.id] });
  const vBArch = mkVideo(org, b, { status: 'archived', storage: 'drive', r2Key: null, driveFileId: 'drv1' });
  const vBUp = mkVideo(org, b, { status: 'uploading' });
  const vAFail = mkVideo(org, a, { status: 'failed' });
  return {
    a, b, g, g2, org, pdId,
    s: { aPriv: aPriv.s.id, aOrg: aOrg.s.id, bPriv: bPriv.s.id, bOrg: bOrg.s.id, bPub: bPub.s.id },
    v: { a: vA.id, b: vB.id, bArch: vBArch.id, bUp: vBUp.id, aFail: vAFail.id },
  };
}
// 本文を送りきる前に退会した状況: ヘッダと本文の前半だけ送り、その間に退会させてから残りを送る。応答のステータスを返す。
async function postWhileLeaving(u, path, body) {
  const url = new URL(`${h.base}${path}`);
  const { request } = await import('node:http');
  const text = JSON.stringify(body);
  const cut = Math.floor(text.length / 2);
  return new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: { authorization: `Bearer ${u.tok}`, 'content-type': 'application/json' } }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.write(text.slice(0, cut));
    setTimeout(() => { h.accounts.markUserDeleted(u.user.id, 5); req.end(text.slice(cut)); }, 50);
  });
}
// 秘密(乗員名・メール・ほかの人の userId)が応答に出ていないこと。
const assertNoLeak = (body, users, label = '') => {
  const text = JSON.stringify(body);
  assert.ok(!text.includes(CREW_SECRET), `${label} 乗員名が出ている`);
  assert.ok(!text.includes('@example.test'), `${label} メールが出ている`);
  for (const u of users) assert.ok(!text.includes(u.user.id), `${label} userId が出ている`);
};

// ---- 作る ----

test('POST /api/shares: 管理者は team・部員は own で 201。token は 128 bit 以上で、url は baseUrl/s/<token>。同じ人・日・権限の有効なリンクは 200 で同じもの', { skip }, async () => {
  const { a, b, pdId } = await scene();
  const t = await json(await api('POST', '/api/shares', a, { practiceDayId: pdId, permission: 'view' }), 201);
  assert.deepEqual(Object.keys(t).sort(), ['id', 'permission', 'scope', 'token', 'url']);
  assert.equal(t.scope, 'team'); assert.equal(t.permission, 'view');
  assert.match(t.id, /^sh_[0-9a-f]{24}$/);
  assert.match(t.token, /^[A-Za-z0-9_-]{22,}$/);
  assert.ok(Buffer.from(t.token, 'base64url').length >= 16);
  assert.equal(t.url, `${BASE}/s/${t.token}`);
  const again = await json(await api('POST', '/api/shares', a, { practiceDayId: pdId, permission: 'view' }), 200);
  assert.deepEqual(again, t);
  // 権限が違えば別のリンク。token も別
  const c = await json(await api('POST', '/api/shares', a, { practiceDayId: pdId, permission: 'comment' }), 201);
  assert.notEqual(c.id, t.id); assert.notEqual(c.token, t.token); assert.equal(c.scope, 'team');
  // 部員は own。人が違えば別のリンク
  const own = await json(await api('POST', '/api/shares', b, { practiceDayId: pdId, permission: 'view' }), 201);
  assert.equal(own.scope, 'own'); assert.notEqual(own.token, t.token);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM practice_shares WHERE practice_day_id = ?').get(pdId).n, 3);
});

test('POST /api/shares: 停止したあとは新しいリンクを作る。管理者でなくなった人が作り直すと own になる', { skip }, async () => {
  const { a, b, org, pdId } = await scene();
  const first = await mkShare(a, pdId);
  assert.equal((await api('DELETE', `/api/shares/${first.id}`, a)).status, 204);
  const second = await json(await api('POST', '/api/shares', a, { practiceDayId: pdId, permission: 'view' }), 201);
  assert.notEqual(second.token, first.token);
  // b が管理者になって team を作り、管理者でなくなったら own を作り直す(古い team は効かなくなる)
  h.accounts.addOrgAdmin(org.id, b.user.id);
  const asAdmin = await mkShare(b, pdId);
  assert.equal(asAdmin.scope, 'team');
  h.db.prepare('DELETE FROM org_admins WHERE user_id = ?').run(b.user.id);
  const asMember = await json(await api('POST', '/api/shares', b, { practiceDayId: pdId, permission: 'view' }), 201);
  assert.equal(asMember.scope, 'own'); assert.notEqual(asMember.id, asAdmin.id);
});

test('POST /api/shares: 入力が不正なら 422、未ログイン・共有ログインは 401、読めない練習日は 404、部員でない人は 403', { skip }, async () => {
  const { a, g, pdId } = await scene();
  const before = h.db.prepare('SELECT COUNT(*) AS n FROM practice_shares').get().n;
  for (const body of [{}, { practiceDayId: pdId }, { permission: 'view' }, { practiceDayId: pdId, permission: 'edit' }, { practiceDayId: 5, permission: 'view' }, []]) {
    assert.equal((await api('POST', '/api/shares', a, body)).status, 422, JSON.stringify(body));
  }
  assert.equal((await api('POST', '/api/shares', null, { practiceDayId: pdId, permission: 'view' })).status, 401);
  const shared = await h.call('POST', '/api/shares', 'shared-secret', { practiceDayId: pdId, permission: 'view' });
  assert.equal(shared.status, 401);
  assert.equal((await api('POST', '/api/shares', a, { practiceDayId: 'pd_nothing', permission: 'view' })).status, 404);
  // 公開の記録があって練習日が見えるだけの外の人は、作れない(部員でない)
  const err = await json(await api('POST', '/api/shares', g, { practiceDayId: pdId, permission: 'view' }), 403);
  assert.equal(err.error.code, 'forbidden');
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM practice_shares').get().n, before);
});

test('POST /api/shares: 個人の練習日は持ち主だけが own で作れる。ほかの人は 404', { skip }, async () => {
  const u = h.mkUser(); const other = h.mkUser();
  const { fin } = await h.recordFull(u, { visibility: 'private' }); // 組織に入っていないので個人の練習日
  const pd = fin.attachedTo.id;
  assert.equal(h.db.prepare('SELECT org_id FROM practice_days WHERE id = ?').get(pd).org_id, null);
  const s = await mkShare(u, pd, 'comment');
  assert.equal(s.scope, 'own');
  assert.equal((await api('POST', '/api/shares', other, { practiceDayId: pd, permission: 'view' })).status, 404);
});

// ---- 一覧・停止 ----

test('GET /api/shares?practiceDayId=: 自分の有効なリンクだけ。停止したものと、人のものは出ない', { skip }, async () => {
  const { a, b, pdId } = await scene();
  const t1 = await mkShare(a, pdId, 'view');
  const t2 = await mkShare(a, pdId, 'comment');
  await mkShare(b, pdId, 'view');
  assert.equal((await api('DELETE', `/api/shares/${t1.id}`, a)).status, 204);
  const rows = await json(await api('GET', `/api/shares?practiceDayId=${pdId}`, a), 200);
  assert.deepEqual(rows, [t2]);
  assert.equal((await api('GET', '/api/shares', a)).status, 422);
  assert.equal((await api('GET', '/api/shares?practiceDayId=pd_nothing', a)).status, 404);
  assert.equal((await api('GET', `/api/shares?practiceDayId=${pdId}`, null)).status, 401);
});

test('DELETE /api/shares/:id: 作った人か組織の管理者だけ(204)。ほかの部員・外の人は 404。何度送っても 204', { skip }, async () => {
  const { a, b, g, org, pdId } = await scene();
  const mine = await mkShare(b, pdId);
  assert.equal((await api('DELETE', `/api/shares/${mine.id}`, g)).status, 404);
  const c = h.mkUser(); h.accounts.linkMember({ orgId: org.id, userId: c.user.id, rosterId: null, now: 1 });
  assert.equal((await api('DELETE', `/api/shares/${mine.id}`, c)).status, 404); // ただの部員
  assert.equal(h.db.prepare('SELECT revoked_at FROM practice_shares WHERE id = ?').get(mine.id).revoked_at, null);
  assert.equal((await api('DELETE', `/api/shares/${mine.id}`, a)).status, 204); // 管理者
  const at = h.db.prepare('SELECT revoked_at FROM practice_shares WHERE id = ?').get(mine.id).revoked_at;
  assert.notEqual(at, null);
  assert.equal((await api('DELETE', `/api/shares/${mine.id}`, b)).status, 204); // 作った人。もう停止済みでも 204
  assert.equal(h.db.prepare('SELECT revoked_at FROM practice_shares WHERE id = ?').get(mine.id).revoked_at, at);
  assert.equal((await api('DELETE', '/api/shares/sh_nothing', a)).status, 404);
  assert.equal((await api('DELETE', `/api/shares/${mine.id}`, null)).status, 401);
});

// ---- 開く ----

test('POST /api/shares/open: token で開くと許可ができる。無効・停止済みは 404、本文の形が違えば 422、未ログイン・共有ログインは 401', { skip }, async () => {
  const { a, g, pdId } = await scene();
  const t = await mkShare(a, pdId, 'comment');
  const opened = await json(await openShare(g, t.token), 200);
  assert.deepEqual(opened, { shareId: t.id, practiceDayId: pdId, permission: 'comment' });
  assert.deepEqual(await json(await openShare(g, t.token), 200), opened); // 二度開いても同じ(許可は 1 つ)
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM practice_share_grants WHERE share_id = ?').get(t.id).n, 1);
  assert.equal((await openShare(g, 'no-such-token')).status, 404);
  assert.equal((await api('POST', '/api/shares/open', g, { token: 5 })).status, 422);
  assert.equal((await api('POST', '/api/shares/open', g, {})).status, 422);
  assert.equal((await openShare(null, t.token)).status, 401);
  assert.equal((await h.call('POST', '/api/shares/open', 'shared-secret', { token: t.token })).status, 401);
  await api('DELETE', `/api/shares/${t.id}`, a);
  const g2 = h.mkUser();
  assert.equal((await openShare(g2, t.token)).status, 404); // 停止後は新しく開けない
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM practice_share_grants WHERE share_id = ?').get(t.id).n, 1);
});

test('停止しても、もう開いた人は読み続けられる。新しく開く人は開けない', { skip }, async () => {
  const { a, g, g2, pdId } = await scene();
  const { shareId, share } = await shareTo(a, g, pdId, 'comment');
  assert.equal((await api('DELETE', `/api/shares/${share.id}`, a)).status, 204);
  assert.equal((await detail(g, shareId)).status, 200);
  assert.equal((await comment(g, shareId, { targetType: 'day', targetId: pdId, text: '停止後も書ける' })).status, 201);
  assert.equal((await openShare(g2, share.token)).status, 404);
  assert.equal((await detail(g2, shareId)).status, 404); // 開いていない人は、id を知っていても読めない
  assert.equal((await openShare(g, share.token)).status, 404); // 開き直しも、停止後は 404
  assert.equal((await api('GET', '/api/shared-practice', g)).status, 200);
  assert.equal((await json(await api('GET', '/api/shared-practice', g), 200)).length, 1);
});

// ---- 共有された練習の一覧・1 件 ----

test('GET /api/shared-practice: 自分が開いた練習の一覧(date の新しい順)。共有した人は表示名だけ', { skip }, async () => {
  const { a, b, g, g2, pdId } = await scene();
  const x = await shareTo(a, g, pdId, 'comment');
  const y = await shareTo(b, g, pdId, 'view');
  // 別の日(2026-10-27)の個人の練習日
  const u = h.mkUser();
  const day2 = (await h.recordFull(u, { visibility: 'private' }, {}, T0 + 86_400_000)).fin.attachedTo.id;
  const z = await shareTo(u, g, day2, 'view');
  const rows = await json(await api('GET', '/api/shared-practice', g), 200);
  assert.equal(rows.length, 3);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['date', 'name', 'permission', 'practiceDayId', 'shareId', 'sharedByName']);
  assert.equal(rows[0].shareId, z.shareId); assert.equal(rows[0].date, '2026-10-27'); assert.equal(rows[0].sharedByName, u.user.name);
  assert.deepEqual(rows.slice(1).map((r) => r.shareId).sort(), [x.shareId, y.shareId].sort());
  assert.deepEqual(rows.slice(1).map((r) => r.date), ['2026-10-26', '2026-10-26']);
  assert.equal(rows.find((r) => r.shareId === x.shareId).permission, 'comment');
  assert.equal(rows.find((r) => r.shareId === x.shareId).sharedByName, a.user.name);
  assertNoLeak(rows, [a, b, u], 'list');
  assert.deepEqual(await json(await api('GET', '/api/shared-practice', g2), 200), []);
  assert.equal((await api('GET', '/api/shared-practice', null)).status, 401);
});

test('GET /api/shared-practice/:shareId: team は org・public の記録と、その日の再生できる動画すべて。乗員・userId・メールは出ない', { skip }, async () => {
  const { a, b, g, pdId, s, v } = await scene();
  const { shareId } = await shareTo(a, g, pdId, 'view');
  const d = await json(await detail(g, shareId), 200);
  assert.deepEqual(Object.keys(d).sort(), ['comments', 'permission', 'practiceDay', 'sessions', 'sharedByName', 'videos']);
  assert.deepEqual(Object.keys(d.practiceDay).sort(), ['date', 'id', 'name']);
  assert.equal(d.practiceDay.id, pdId); assert.equal(d.practiceDay.date, '2026-10-26');
  assert.equal(d.permission, 'view'); assert.equal(d.sharedByName, a.user.name);
  assert.deepEqual(ids(d.sessions), [s.aOrg, s.bOrg, s.bPub].sort()); // private は出ない
  assert.deepEqual(Object.keys(d.sessions[0]).sort(), ['boatNo', 'endedMs', 'id', 'role', 'startedMs']);
  const bOrg = d.sessions.find((x) => x.id === s.bOrg);
  assert.deepEqual(bOrg, { id: s.bOrg, role: 'sailing', boatNo: '2223', startedMs: T0 + 1_800_000, endedMs: T0 + 1_800_000 + 5000 });
  assert.deepEqual(ids(d.videos), [v.a, v.b, v.bArch].sort()); // uploading・failed は出ない
  assert.deepEqual(Object.keys(d.videos[0]).sort(), ['alsoInShot', 'durationS', 'id', 'offsetMs', 'recordedAt', 'targetSessionId']);
  // 動画の撮影対象は、見える記録だけ(private の記録の id は出さない)
  const vb = d.videos.find((x) => x.id === v.b);
  assert.equal(vb.targetSessionId, null); assert.deepEqual(vb.alsoInShot, [s.bOrg]);
  assertNoLeak(d, [a, b], 'detail');
});

test('GET /api/shared-practice/:shareId: own は作った人の記録(private も)と、作った人が上げた動画だけ。ほかの人の記録・動画・コメントは出ない', { skip }, async () => {
  const { a, b, g, org, pdId, s, v } = await scene();
  // コメント: b の private 記録(own で見える)・a の org 記録(見えない)・b の動画(見える)・a の動画(見えない)・練習日
  await json(await api('POST', '/api/comments', b, { targetType: 'session', targetId: s.bPriv, text: 'bの記録へ' }), 201);
  await json(await api('POST', '/api/comments', a, { targetType: 'session', targetId: s.aOrg, text: 'aの記録へ' }), 201);
  await json(await api('POST', '/api/comments', b, { targetType: 'video', targetId: v.b, positionMs: 1000, text: 'bの動画へ' }), 201);
  await json(await api('POST', '/api/comments', a, { targetType: 'video', targetId: v.a, positionMs: 1000, text: 'aの動画へ' }), 201);
  await json(await api('POST', '/api/comments', b, { targetType: 'day', targetId: pdId, text: '練習日へ' }), 201);
  const { shareId } = await shareTo(b, g, pdId, 'view');
  const d = await json(await detail(g, shareId), 200);
  assert.deepEqual(ids(d.sessions), [s.bOrg, s.bPriv, s.bPub].sort());
  assert.deepEqual(ids(d.videos), [v.b, v.bArch].sort());
  assert.deepEqual(d.comments.map((c) => c.text).sort(), ['bの記録へ', 'bの動画へ', '練習日へ'].sort());
  assert.equal(d.sharedByName, b.user.name);
  assertNoLeak(d, [a, b], 'own');
  assert.ok(org);
});

test('コメントの形: authorName は表示名だけで、userId は出ない。自分のコメントは isMine', { skip }, async () => {
  const { a, g, pdId, s } = await scene();
  await json(await api('POST', '/api/comments', a, { targetType: 'session', targetId: s.aOrg, text: '部員の一言', tag: 'good' }), 201);
  const { shareId } = await shareTo(a, g, pdId, 'comment');
  const mine = await json(await comment(g, shareId, { targetType: 'day', targetId: pdId, text: '見ました' }), 201);
  assert.deepEqual(Object.keys(mine).sort(), ['authorName', 'createdAt', 'id', 'isMine', 'positionMs', 'tag', 'targetId', 'targetType', 'text', 'updatedAt']);
  assert.equal(mine.authorName, g.user.name); assert.equal(mine.isMine, true); assert.equal(mine.positionMs, null); assert.equal(mine.tag, null);
  const d = await json(await detail(g, shareId), 200);
  const byText = (x, y) => (x[0] < y[0] ? -1 : 1);
  assert.deepEqual(d.comments.map((c) => [c.text, c.authorName, c.isMine, c.tag]).sort(byText), [['見ました', g.user.name, true, null], ['部員の一言', a.user.name, false, 'good']].sort(byText));
  assertNoLeak(d, [a, g], 'comments');
});

test('team のリンクでは、練習日のコメントは開いた人にも読める(権限は view でも)。見えない記録・動画のコメントは出さない', { skip }, async () => {
  const { a, g, pdId, s } = await scene();
  await json(await api('POST', '/api/comments', a, { targetType: 'day', targetId: pdId, text: '練習日のコメント' }), 201);
  await json(await api('POST', '/api/comments', a, { targetType: 'session', targetId: s.aPriv, text: '見えない記録' }), 201); // team では a の private は出ない
  const { shareId } = await shareTo(a, g, pdId, 'view');
  const d = await json(await detail(g, shareId), 200);
  assert.deepEqual(d.comments.map((c) => c.text), ['練習日のコメント']);
});

test('own のリンクで読む人には、練習日のコメントは「リンクを作った人」と「読んでいる本人」の分だけ。記録・動画のコメントは今までどおり。team は全部', { skip }, async () => {
  const { a, b, g, g2, org, pdId, s, v } = await scene();
  const c = h.mkUser(); h.accounts.linkMember({ orgId: org.id, userId: c.user.id, rosterId: null, now: 1 });
  const post = async (u, body) => json(await api('POST', '/api/comments', u, body), 201);
  await post(a, { targetType: 'day', targetId: pdId, text: '管理者の練習日コメント' });
  await post(b, { targetType: 'day', targetId: pdId, text: '作った人の練習日コメント' });
  await post(c, { targetType: 'day', targetId: pdId, text: '別の部員の練習日コメント' });
  await post(a, { targetType: 'session', targetId: s.bOrg, text: '記録への部員コメント' });
  await post(c, { targetType: 'video', targetId: v.b, positionMs: 0, text: '動画への部員コメント' });
  const onTargets = ['記録への部員コメント', '動画への部員コメント'];

  const { shareId, share } = await shareTo(b, g, pdId, 'comment');
  assert.equal(share.scope, 'own');
  await json(await openShare(g2, share.token), 200);
  const gMine = await json(await comment(g, shareId, { targetType: 'day', targetId: pdId, text: 'g の練習日コメント' }), 201); // 書けるのは今までどおり
  await json(await comment(g2, shareId, { targetType: 'day', targetId: pdId, text: 'g2 の練習日コメント' }), 201);
  const texts = async (u, id) => (await json(await detail(u, id), 200)).comments.map((x) => x.text).sort();
  assert.deepEqual(await texts(g, shareId), ['作った人の練習日コメント', 'g の練習日コメント', ...onTargets].sort());
  assert.deepEqual(await texts(g2, shareId), ['作った人の練習日コメント', 'g2 の練習日コメント', ...onTargets].sort());
  assert.equal((await json(await detail(g, shareId), 200)).comments.find((x) => x.id === gMine.id).isMine, true);

  const all = ['管理者の練習日コメント', '作った人の練習日コメント', '別の部員の練習日コメント', 'g の練習日コメント', 'g2 の練習日コメント'];
  // 部員は、own のリンクから読んでも、今までどおり全部
  await json(await openShare(c, share.token), 200);
  assert.deepEqual(await texts(c, shareId), [...all, ...onTargets].sort());
  // team のリンクは、外の人にも練習日のコメント全部
  const team = await shareTo(a, g, pdId, 'view');
  const teamTexts = await texts(g, team.shareId);
  assert.deepEqual(teamTexts.filter((t) => t.endsWith('練習日コメント')), [...all].sort());
});

test('own のリンクを開いた人は、通常の API(コメントの一覧・件数・編集・削除・通報)でも、ほかの部員の練習日コメントに届かない', { skip }, async () => {
  const { a, b, g, pdId } = await scene();
  const hidden = await json(await api('POST', '/api/comments', a, { targetType: 'day', targetId: pdId, text: '管理者の練習日コメント' }), 201);
  const { shareId } = await shareTo(b, g, pdId, 'comment');
  const mine = await json(await comment(g, shareId, { targetType: 'day', targetId: pdId, text: 'g の練習日コメント' }), 201);
  assert.equal((await api('GET', `/api/comments?dayId=${pdId}`, g)).status, 200); // 公開の記録があるので、練習日そのものは見える
  assert.deepEqual((await json(await api('GET', `/api/comments?dayId=${pdId}`, g), 200)).comments, []);
  const pub = await json(await api('GET', '/api/practice-days?scope=public', g), 200);
  assert.equal(pub.find((d) => d.id === pdId).commentCount, 0);
  for (const id of [hidden.id, mine.id]) {
    assert.equal((await api('PATCH', `/api/comments/${id}`, g, { text: 'x' })).status, 404);
    assert.equal((await api('DELETE', `/api/comments/${id}`, g)).status, 404);
    assert.equal((await api('POST', '/api/reports', g, { targetType: 'comment', targetId: id, reason: 'x' })).status, 404);
  }
});

// ---- 読めなくなるとき ----

test('作った人が退部したら、開いた人にも読めない・一覧に出ない・新しく開けない。戻れば読める', { skip }, async () => {
  const { b, g, org, pdId } = await scene();
  const { shareId, share } = await shareTo(b, g, pdId, 'comment');
  assert.equal((await detail(g, shareId)).status, 200);
  h.accounts.unlinkMember(org.id, b.user.id);
  assert.equal((await detail(g, shareId)).status, 404);
  assert.equal((await comment(g, shareId, { targetType: 'day', targetId: pdId, text: 'x' })).status, 404);
  assert.deepEqual(await json(await api('GET', '/api/shared-practice', g), 200), []);
  assert.equal((await openShare(h.mkUser(), share.token)).status, 404);
  assert.deepEqual(await json(await api('GET', `/api/shares?practiceDayId=${pdId}`, b), 200), []); // 公開の記録で日が見えても、作った人の有効なリンクとしては出ない
  h.accounts.linkMember({ orgId: org.id, userId: b.user.id, rosterId: null, now: 1 });
  assert.equal((await detail(g, shareId)).status, 200);
});

test('作った人が退会したら読めない。team は作った人が管理者でなくなったら読めない', { skip }, async () => {
  const { a, b, g, org, pdId } = await scene();
  const t = await shareTo(a, g, pdId, 'view');
  const o = await shareTo(b, g, pdId, 'view');
  h.db.prepare('DELETE FROM org_admins WHERE org_id = ? AND user_id = ?').run(org.id, a.user.id);
  assert.equal((await detail(g, t.shareId)).status, 404); // team は管理者のときだけ
  assert.equal((await detail(g, o.shareId)).status, 200); // own は部員なら
  h.accounts.markUserDeleted(b.user.id, 5);
  assert.equal((await detail(g, o.shareId)).status, 404);
  assert.deepEqual(await json(await api('GET', '/api/shared-practice', g), 200), []);
});

test('Web の互換 API で練習日を削除すると、その共有リンクと許可も消える(別の日のリンクは残る)', { skip }, async () => {
  const u = h.mkUser(); const g = h.mkUser();
  const org = h.mkOrg(u);
  const d1 = (await h.recordFull(u, { visibility: 'org' }, orgH(org), T0 + 86_400_000 * 5)).fin.attachedTo.id;
  const d2 = (await h.recordFull(u, { visibility: 'org' }, orgH(org), T0 + 86_400_000 * 6)).fin.attachedTo.id;
  const one = await shareTo(u, g, d1, 'view');
  const two = await shareTo(u, g, d2, 'view');
  assert.equal((await api('DELETE', `/api/projects/${encodeURIComponent(d1)}`, u, undefined, orgH(org))).status, 200);
  const n = (sql, ...a) => h.db.prepare(sql).get(...a).n;
  assert.equal(n('SELECT COUNT(*) AS n FROM practice_shares WHERE practice_day_id = ?', d1), 0);
  assert.equal(n('SELECT COUNT(*) AS n FROM practice_share_grants WHERE share_id = ?', one.share.id), 0);
  assert.equal((await openShare(h.mkUser(), one.share.token)).status, 404);
  assert.equal((await detail(g, two.shareId)).status, 200);
  assert.equal(n('SELECT COUNT(*) AS n FROM practice_share_grants WHERE share_id = ?', two.share.id), 1);
});

test('練習日が無くなったら 404。開いた本人が退会しても他の人には影響しない', { skip }, async () => {
  const { a, g, pdId } = await scene();
  const { shareId } = await shareTo(a, g, pdId, 'view');
  h.db.prepare('DELETE FROM practice_days WHERE id = ?').run(pdId);
  assert.equal((await detail(g, shareId)).status, 404);
  assert.deepEqual(await json(await api('GET', '/api/shared-practice', g), 200), []);
});

// ---- コメントを書く ----

test('POST .../comments: 権限が view なら 403、comment なら 201。対象は見える練習日・記録・動画だけ(見えなければ 404)', { skip }, async () => {
  const { a, b, g, g2, org, pdId, s, v } = await scene();
  const view = await shareTo(a, g, pdId, 'view');
  const nBefore = h.db.prepare('SELECT COUNT(*) AS n FROM comments').get().n;
  const r = await json(await comment(g, view.shareId, { targetType: 'day', targetId: pdId, text: 'view では書けない' }), 403);
  assert.equal(r.error.code, 'forbidden');
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM comments').get().n, nBefore);

  const c = await shareTo(a, g2, pdId, 'comment');
  const day = await json(await comment(g2, c.shareId, { targetType: 'day', targetId: pdId, text: '練習日へ', tag: 'good' }), 201);
  assert.equal(day.tag, 'good');
  const sess = await json(await comment(g2, c.shareId, { targetType: 'session', targetId: s.bOrg, text: '記録へ' }), 201);
  assert.equal(sess.targetId, s.bOrg);
  const vid = await json(await comment(g2, c.shareId, { targetType: 'video', targetId: v.bArch, positionMs: 2500, text: '動画へ' }), 201);
  assert.equal(vid.positionMs, 2500);
  // コメントは組織の ID を持つ(部員には、自分の組織の練習のコメントとして見える)
  for (const x of [day, sess, vid]) assert.equal(h.db.prepare('SELECT org_id FROM comments WHERE id = ?').get(x.id).org_id, org.id);
  const seen = await json(await api('GET', `/api/comments?dayId=${pdId}`, b), 200);
  assert.ok(seen.comments.some((x) => x.id === day.id));
  assert.ok(seen.comments.some((x) => x.id === sess.id));
  assert.ok(seen.comments.some((x) => x.id === vid.id));

  // 見えない対象は 404: private の記録・uploading の動画・別の練習日・無い対象
  for (const body of [
    { targetType: 'session', targetId: s.aPriv, text: 'x' },
    { targetType: 'session', targetId: s.bPriv, text: 'x' },
    { targetType: 'video', targetId: v.bUp, positionMs: 0, text: 'x' },
    { targetType: 'video', targetId: v.aFail, positionMs: 0, text: 'x' },
    { targetType: 'day', targetId: 'pd_other', text: 'x' },
    { targetType: 'session', targetId: 'nothing', text: 'x' },
  ]) assert.equal((await comment(g2, c.shareId, body)).status, 404, JSON.stringify(body));
  // 入力の誤りは 422
  for (const body of [{ targetType: 'day', targetId: pdId, text: '' }, { targetType: 'video', targetId: v.a, text: 'x' }, { targetType: 'race', targetId: 'r', text: 'x' }, { targetType: 'day', targetId: pdId, text: 'x', positionMs: 1 }]) {
    assert.equal((await comment(g2, c.shareId, body)).status, 422, JSON.stringify(body));
  }
});

test('POST .../comments: own のリンクでは、作った人以外の記録・動画には書けない。開いていない人・未ログイン・共有ログインは書けない', { skip }, async () => {
  const { a, b, g, g2, pdId, s, v } = await scene();
  const { shareId } = await shareTo(b, g, pdId, 'comment');
  assert.equal((await comment(g, shareId, { targetType: 'session', targetId: s.bPriv, text: 'bの private は見える' })).status, 201);
  assert.equal((await comment(g, shareId, { targetType: 'session', targetId: s.aOrg, text: 'x' })).status, 404);
  assert.equal((await comment(g, shareId, { targetType: 'video', targetId: v.a, positionMs: 0, text: 'x' })).status, 404);
  assert.equal((await comment(g2, shareId, { targetType: 'day', targetId: pdId, text: 'x' })).status, 404);
  assert.equal((await comment(null, shareId, { targetType: 'day', targetId: pdId, text: 'x' })).status, 401);
  assert.equal((await h.call('POST', `/api/shared-practice/${shareId}/comments`, 'shared-secret', { targetType: 'day', targetId: pdId, text: 'x' })).status, 401);
  assert.ok(a);
});

test('本文を待つ間に退会していたら 401: リンクを作る・開く・コメントを書く(何も残さない)', { skip }, async () => {
  const { a, org, pdId } = await scene();
  const t = await mkShare(a, pdId, 'comment');
  const n = (sql) => h.db.prepare(sql).get().n;
  const [shares0, grants0, comments0] = [n('SELECT COUNT(*) AS n FROM practice_shares'), n('SELECT COUNT(*) AS n FROM practice_share_grants'), n('SELECT COUNT(*) AS n FROM comments')];
  const m1 = h.mkUser(); const m2 = h.mkUser(); const m3 = h.mkUser();
  h.accounts.linkMember({ orgId: org.id, userId: m1.user.id, rosterId: null, now: 1 });
  assert.equal(await postWhileLeaving(m1, '/api/shares', { practiceDayId: pdId, permission: 'view' }), 401);
  assert.equal(await postWhileLeaving(m2, '/api/shares/open', { token: t.token }), 401);
  const opened = await json(await openShare(m3, t.token), 200);
  h.accounts.markUserDeleted(m3.user.id, 5); // 以降は認証で 401 になるので、コメントは別の人で確かめる
  const m4 = h.mkUser();
  await json(await openShare(m4, t.token), 200);
  assert.equal(await postWhileLeaving(m4, `/api/shared-practice/${opened.shareId}/comments`, { targetType: 'day', targetId: pdId, text: '遅れて届いた' }), 401);
  assert.equal(n('SELECT COUNT(*) AS n FROM practice_shares'), shares0);
  assert.equal(n('SELECT COUNT(*) AS n FROM practice_share_grants'), grants0 + 2); // m3・m4 が開いた分だけ(m2 は開けなかった)
  assert.equal(n('SELECT COUNT(*) AS n FROM comments'), comments0);
});

// ---- 航跡・動画 ----

test('GET .../sessions/:sid/track: 見える記録の航跡だけ。名前・乗員・userId は出ない。見えない記録は 404', { skip }, async () => {
  const { a, b, g, pdId, s } = await scene();
  const { shareId } = await shareTo(a, g, pdId, 'view');
  const t = await json(await api('GET', `/api/shared-practice/${shareId}/sessions/${s.bOrg}/track`, g), 200);
  assert.equal(t.points.length, 5);
  assert.ok(t.bounds); assert.ok(t.tRange);
  assert.equal(t.id, s.bOrg);
  assertNoLeak(t, [a, b], 'track');
  assert.equal((await api('GET', `/api/shared-practice/${shareId}/sessions/${s.bPriv}/track`, g)).status, 404);
  assert.equal((await api('GET', `/api/shared-practice/${shareId}/sessions/nothing/track`, g)).status, 404);
  assert.equal((await api('GET', `/api/shared-practice/${shareId}/sessions/${s.bOrg}/track`, h.mkUser())).status, 404);
  assert.equal((await api('GET', `/api/shared-practice/${shareId}/sessions/${s.bOrg}/track`, null)).status, 401);
  // own では、作った人以外の記録の航跡は 404
  const own = await shareTo(b, g, pdId, 'view');
  assert.equal((await api('GET', `/api/shared-practice/${own.shareId}/sessions/${s.bPriv}/track`, g)).status, 200);
  assert.equal((await api('GET', `/api/shared-practice/${own.shareId}/sessions/${s.aOrg}/track`, g)).status, 404);
});

test('GET .../videos/:vid/stream・media: 見える動画だけ(練習動画と同じ処理)。見えない動画は 404', { skip }, async () => {
  const { a, b, g, pdId, v } = await scene();
  const { shareId } = await shareTo(a, g, pdId, 'view');
  const ready = await json(await api('GET', `/api/shared-practice/${shareId}/videos/${v.a}/stream`, g), 200);
  assert.match(ready.url, /^https?:\/\//); assert.ok(ready.expiresAt > 0);
  const arch = await json(await api('GET', `/api/shared-practice/${shareId}/videos/${v.bArch}/stream`, g), 200);
  assert.deepEqual(arch, { url: `/api/shared-practice/${shareId}/videos/${v.bArch}/media`, expiresAt: null });
  const media = await api('GET', arch.url, g);
  assert.equal(media.status, 200);
  assert.equal(Buffer.from(await media.arrayBuffer()).length, 300);
  for (const id of [v.bUp, v.aFail, 'nothing']) assert.equal((await api('GET', `/api/shared-practice/${shareId}/videos/${id}/stream`, g)).status, 404, id);
  assert.equal((await api('GET', `/api/shared-practice/${shareId}/videos/${v.bUp}/media`, g)).status, 404);
  assert.equal((await api('GET', `/api/shared-practice/${shareId}/videos/${v.a}/stream`, h.mkUser())).status, 404);
  assert.equal((await api('GET', `/api/shared-practice/${shareId}/videos/${v.a}/stream`, null)).status, 401);
  // own(b のリンク)では a の動画は見えない
  const own = await shareTo(b, g, pdId, 'view');
  assert.equal((await api('GET', `/api/shared-practice/${own.shareId}/videos/${v.a}/stream`, g)).status, 404);
  assert.equal((await api('GET', `/api/shared-practice/${own.shareId}/videos/${v.b}/stream`, g)).status, 200);
});

// ---- 通常の API は変わらない ----

test('共有を開いても、通常の練習日 API・コメント API・記録 API の読める範囲は広がらない', { skip }, async () => {
  const a = h.mkUser(); const g = h.mkUser();
  const org = h.mkOrg(a);
  const priv = await h.recordFull(a, { visibility: 'private', crew: crewOf(a) }, orgH(org)); // 日の中身は private だけ
  const pdId = priv.fin.attachedTo.id;
  const { shareId } = await shareTo(a, g, pdId, 'comment');
  assert.equal((await detail(g, shareId)).status, 200);
  assert.equal((await api('GET', `/api/practice-days/${pdId}`, g)).status, 404);
  assert.equal((await api('GET', `/api/comments?dayId=${pdId}`, g)).status, 404);
  assert.equal((await api('POST', '/api/comments', g, { targetType: 'day', targetId: pdId, text: 'x' })).status, 404);
  assert.equal((await api('GET', `/api/sessions/${priv.s.id}/track`, g)).status, 404);
  const pub = await json(await api('GET', '/api/practice-days?scope=public', g), 200);
  assert.ok(!pub.some((d) => d.id === pdId)); // 公開の一覧にも、共有されただけの練習日は出ない
});

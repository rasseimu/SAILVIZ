// test/comments-api.test.js — コメント API(/api/comments。016): 練習日・記録・動画へのコメントの読み書きと、読める人の規則。合成データのみ。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, clock, T0 } from './helpers/apiHarness.js';

let h;
before(async () => { if (!skip) h = await startApi(); });
after(async () => { if (h) await h.close(); });

const orgH = (org) => ({ 'x-sailviz-org': org.id });
const post = (u, body, headers) => h.call('POST', '/api/comments', u?.tok, body, headers);
const list = (u, dayId, headers) => h.call('GET', `/api/comments?dayId=${encodeURIComponent(dayId)}`, u?.tok, undefined, headers);
const patch = (u, id, body, headers) => h.call('PATCH', `/api/comments/${encodeURIComponent(id)}`, u?.tok, body, headers);
const del = (u, id, headers) => h.call('DELETE', `/api/comments/${encodeURIComponent(id)}`, u?.tok, undefined, headers);
const rows = async (r) => (await r.json()).comments;
const nComments = () => Number(h.db.prepare('SELECT COUNT(*) AS n FROM comments').get().n);
let vseq = 0;
const mkVideo = (org, uploader, over = {}) => {
  vseq += 1;
  return h.videos.create({
    id: `vid_${vseq}`, orgId: org.id, practiceDate: '2026-10-26', uploaderUserId: uploader.user.id, originalName: `v${vseq}.mov`,
    recordedAt: 1_000 + vseq, durationS: 60, sizeBytes: 100, storage: 'r2', r2Key: `videos/${org.id}/v${vseq}.mp4`, status: 'ready', createdAt: 0, ...over,
  });
};
// 組織(a が管理者、b が部員)と、その日に記録した private・org・public の 3 つ。
async function scene() {
  const a = h.mkUser(); const b = h.mkUser(); const c = h.mkUser(); const d = h.mkUser();
  const org = h.mkOrg(a, b);
  const org2 = h.mkOrg(d);
  const priv = await h.recordFull(a, { visibility: 'private' }, orgH(org));
  const orgS = await h.recordFull(a, { visibility: 'org', boatNo: '4322' }, orgH(org), T0 + 3600_000);
  const pub = await h.recordFull(a, { visibility: 'public', boatNo: '4323' }, orgH(org), T0 + 7200_000);
  const pdId = priv.fin.attachedTo.id;
  assert.equal(orgS.fin.attachedTo.id, pdId);
  assert.equal(pub.fin.attachedTo.id, pdId);
  return { a, b, c, d, org, org2, pdId, priv: priv.s.id, orgS: orgS.s.id, pub: pub.s.id };
}

test('POST: 練習日・記録・動画にコメントを書け、1 件の形で返る。組織の ID を持つ', { skip }, async () => {
  const { a, b, org, pdId, orgS } = await scene();
  const v = mkVideo(org, a);
  h.accounts.updateUser(b.user.id, { accountKind: 'coach' });

  const r = await post(b, { targetType: 'day', targetId: pdId, text: 'よい練習でした', tag: 'good' }, orgH(org));
  assert.equal(r.status, 201);
  const day = await r.json();
  assert.match(day.id, /^cm_[0-9a-f]{24}$/);
  assert.deepEqual({ ...day, id: undefined }, {
    id: undefined, targetType: 'day', targetId: pdId, positionMs: null, tag: 'good', text: 'よい練習でした',
    createdAt: clock, updatedAt: clock,
    author: { userId: b.user.id, name: b.user.name, accountKind: 'coach' }, canEdit: true, canDelete: true,
    atMs: null, attributes: [], raceId: null, mentions: [],
  });
  assert.equal(h.db.prepare('SELECT org_id FROM comments WHERE id = ?').get(day.id).org_id, org.id);

  const s = await (await post(b, { targetType: 'session', targetId: orgS, text: '風下の回し方', tag: 'issue' }, orgH(org))).json();
  assert.equal(s.targetType, 'session'); assert.equal(s.targetId, orgS); assert.equal(s.positionMs, null); assert.equal(s.tag, 'issue');
  assert.equal(h.db.prepare('SELECT org_id FROM comments WHERE id = ?').get(s.id).org_id, org.id);

  const vr = await post(b, { targetType: 'video', targetId: v.id, positionMs: 12_500, text: 'ここ' }, orgH(org));
  assert.equal(vr.status, 201);
  const vc = await vr.json();
  assert.equal(vc.positionMs, 12_500); assert.equal(vc.tag, null); assert.equal(vc.author.userId, b.user.id);
  assert.equal(h.db.prepare('SELECT org_id FROM comments WHERE id = ?').get(vc.id).org_id, org.id);
  // 立場が無い人は accountKind が null
  assert.equal((await (await post(a, { targetType: 'day', targetId: pdId, text: 'x' }, orgH(org))).json()).author.accountKind, null);
});

test('POST: 組織なしの個人の練習日のコメントは組織の ID が null', { skip }, async () => {
  const u = h.mkUser();
  const { s, fin } = await h.recordFull(u, { visibility: 'private' });
  const r = await post(u, { targetType: 'day', targetId: fin.attachedTo.id, text: 'メモ' });
  assert.equal(r.status, 201);
  const c = await r.json();
  assert.equal(h.db.prepare('SELECT org_id FROM comments WHERE id = ?').get(c.id).org_id, null);
  assert.equal(c.canDelete, true);
  assert.equal((await post(u, { targetType: 'session', targetId: s.id, text: 'メモ2' })).status, 201);
  assert.equal((await rows(await list(u, fin.attachedTo.id))).length, 2);
});

test('POST: 入力が不正なら 422 で何も保存しない。positionMs は動画だけ必須', { skip }, async () => {
  const { a, org, pdId, pub } = await scene();
  const v = mkVideo(org, a);
  const before = nComments();
  const bads = [
    { targetType: 'day', targetId: pdId, text: '' },
    { targetType: 'day', targetId: pdId, text: '   ' },
    { targetType: 'day', targetId: pdId, text: 'a'.repeat(1001) },
    { targetType: 'day', targetId: pdId },
    { targetType: 'day', targetId: pdId, text: 'a', tag: 'bad' },
    { targetType: 'day', targetId: pdId, text: 'a', positionMs: 0 },
    { targetType: 'session', targetId: pub, text: 'a', positionMs: 100 },
    { targetType: 'video', targetId: v.id, text: 'a' },
    { targetType: 'video', targetId: v.id, text: 'a', positionMs: -1 },
    { targetType: 'video', targetId: v.id, text: 'a', positionMs: 1.5 },
    { targetType: 'race', targetId: 'r', text: 'a' },
    { targetType: 'day', text: 'a' },
    { targetId: pdId, text: 'a' },
    [],
  ];
  for (const b of bads) {
    const r = await post(a, b, orgH(org));
    assert.equal(r.status, 422, JSON.stringify(b));
    assert.equal((await r.json()).error.code, 'invalid_input');
  }
  const broken = await h.call('POST', '/api/comments', a.tok, '{not json', { ...orgH(org), 'content-type': 'application/json' });
  assert.equal(broken.status, 422);
  assert.equal(nComments(), before);
  // 境目の値は通る
  assert.equal((await post(a, { targetType: 'day', targetId: pdId, text: 'a'.repeat(1000) }, orgH(org))).status, 201);
  assert.equal((await post(a, { targetType: 'video', targetId: v.id, text: 'a', positionMs: 0 }, orgH(org))).status, 201);
});

test('未ログインは 401、所属しない組織を名乗れば 403、共有ログインは使えない', { skip }, async () => {
  const { a, org, pdId } = await scene();
  assert.equal((await post(null, { targetType: 'day', targetId: pdId, text: 'a' })).status, 401);
  assert.equal((await list(null, pdId)).status, 401);
  assert.equal((await patch(null, 'cm_x', { text: 'a' })).status, 401);
  assert.equal((await del(null, 'cm_x')).status, 401);
  const stranger = h.mkUser();
  const f = await post(stranger, { targetType: 'day', targetId: pdId, text: 'a' }, orgH(org));
  assert.equal(f.status, 403);
  assert.equal((await f.json()).error.code, 'org_forbidden');
  assert.equal((await list(a, pdId, orgH(org))).status, 200);
  // 共有ログイン(個人のアカウントではない)はコメントを使えない
  assert.equal((await h.call('GET', `/api/comments?dayId=${pdId}`, 'shared-secret')).status, 401);
});

test('GET: dayId が必要。読めない練習日は、無い練習日と同じ 404', { skip }, async () => {
  const { a, c, org, pdId } = await scene();
  const noId = await h.call('GET', '/api/comments', a.tok, undefined, orgH(org));
  assert.equal(noId.status, 422);
  assert.equal((await noId.json()).error.code, 'invalid_input');
  assert.equal((await h.call('GET', '/api/comments?dayId=', a.tok)).status, 422);
  // c は組織の外で、この日の中身(private・org・public のうち public)が読める → 日は見える
  assert.equal((await list(c, pdId)).status, 200);
  // 読める中身が無い日(private の記録だけ)は、部外者には 404 で、無い日と同じ応答
  const solo = h.mkUser();
  const { fin } = await h.recordFull(solo, { visibility: 'private' });
  const hidden = await list(c, fin.attachedTo.id);
  const missing = await list(c, 'pd_nothing');
  assert.equal(hidden.status, 404);
  assert.deepEqual(await hidden.json(), await missing.json());
  assert.equal((await list(solo, fin.attachedTo.id)).status, 200);
});

test('GET: 主体が読める記録・動画のコメントだけ。他人の private の記録のコメントは出ない', { skip }, async () => {
  const { a, b, c, d, org, org2, pdId, priv, orgS, pub } = await scene();
  const v = mkVideo(org, a);
  const mk = async (u, t, id, text, extra = {}) => (await (await post(u, { targetType: t, targetId: id, text, ...extra }, orgH(u === d ? org2 : org))).json());
  const cDay = await mk(a, 'day', pdId, '日');
  const cPriv = await mk(a, 'session', priv, '自分の記録だけ');
  const cOrg = await mk(b, 'session', orgS, '組織の記録');
  const cPub = await mk(a, 'session', pub, '公開の記録');
  const cVid = await mk(b, 'video', v.id, '動画', { positionMs: 3000 });

  const idsOf = async (u, headers) => (await rows(await list(u, pdId, headers))).map((x) => x.id);
  assert.deepEqual((await idsOf(a, orgH(org))).sort(), [cDay.id, cPriv.id, cOrg.id, cPub.id, cVid.id].sort());
  // b は a の private の記録のコメントを読めない
  assert.deepEqual((await idsOf(b, orgH(org))).sort(), [cDay.id, cOrg.id, cPub.id, cVid.id].sort());
  // 組織の外(c は組織なし、d は別の組織)は、公開の記録のコメントだけ。練習日のコメント(チーム内の話)と動画は部員だけ
  assert.deepEqual((await idsOf(c)).sort(), [cPub.id]);
  assert.deepEqual((await idsOf(d, orgH(org2))).sort(), [cPub.id]);
});

test('練習日のコメントは、組織の練習日ならその組織の部員だけ(公開の記録があって練習日が見えるだけの外の人には読み書きできない)', { skip }, async () => {
  const { a, b, c, d, org, org2, pdId, pub } = await scene();
  const day = (await (await post(b, { targetType: 'day', targetId: pdId, text: 'チーム内の話' }, orgH(org))).json());
  const sess = (await (await post(a, { targetType: 'session', targetId: pub, text: '公開の記録へ' }, orgH(org))).json());
  const ownIds = async (u, headers) => (await rows(await list(u, pdId, headers))).map((x) => x.id);
  // 外の人: 日は見える(200)が、練習日のコメントは出ず、公開の記録のコメントだけ出る
  for (const [u, hd] of [[c, undefined], [d, orgH(org2)]]) {
    assert.deepEqual(await ownIds(u, hd), [sess.id]);
    // 書けない(404)・直せない(404)・消せない(404)。書いた本人でなくても、存在を漏らさない
    const w = await post(u, { targetType: 'day', targetId: pdId, text: 'x' }, hd);
    assert.equal(w.status, 404);
    assert.equal((await w.json()).error.code, 'not_found');
    assert.equal((await patch(u, day.id, { text: 'y' }, hd)).status, 404);
    assert.equal((await del(u, day.id, hd)).status, 404);
  }
  assert.deepEqual((await ownIds(b, orgH(org))).sort(), [day.id, sess.id].sort()); // 部員には出る
  // 外の人が拒否されたあとも、コメントは変わらず残る
  assert.equal(h.db.prepare('SELECT text FROM comments WHERE id = ?').get(day.id).text, 'チーム内の話');
  // 外の人が公開の記録に書いたコメントは、練習日のコメントの規則に影響されない(記録が読める間は読める・直せる・消せる)
  const mine = await (await post(c, { targetType: 'session', targetId: pub, text: '外の人から' })).json();
  assert.equal((await patch(c, mine.id, { text: '直した' })).status, 200);
  assert.equal((await del(c, mine.id)).status, 204);
});

test('個人の練習日のコメントは持ち主だけ。ほかの人は、公開の記録があって練習日が見えても読み書きできない', { skip }, async () => {
  const owner = h.mkUser(); const other = h.mkUser();
  const { s, fin } = await h.recordFull(owner, { visibility: 'public' });
  const pdId = fin.attachedTo.id;
  assert.equal(h.db.prepare('SELECT org_id FROM practice_days WHERE id = ?').get(pdId).org_id, null);
  const mine = await (await post(owner, { targetType: 'day', targetId: pdId, text: '自分用のメモ' })).json();
  const pubC = await (await post(owner, { targetType: 'session', targetId: s.id, text: '公開の記録へ' })).json();
  assert.deepEqual((await rows(await list(owner, pdId))).map((x) => x.id).sort(), [mine.id, pubC.id].sort());
  assert.deepEqual((await rows(await list(other, pdId))).map((x) => x.id), [pubC.id]);
  assert.equal((await post(other, { targetType: 'day', targetId: pdId, text: 'x' })).status, 404);
  assert.equal((await patch(other, mine.id, { text: 'y' })).status, 404);
  assert.equal((await del(other, mine.id)).status, 404);
  // 記録のほうには書ける(公開だから)
  assert.equal((await post(other, { targetType: 'session', targetId: s.id, text: '読みました' })).status, 201);
});

test('GET: createdAt の昇順(同時刻は id 順)で、1 件の形で返る', { skip }, async () => {
  const { a, org, pdId } = await scene();
  const mk = (id, at) => h.comments.insert({ id, orgId: org.id, targetType: 'day', targetId: pdId, text: id, authorUserId: a.user.id, now: at });
  mk('cm_c', 30); mk('cm_a2', 10); mk('cm_a1', 10); mk('cm_b', 20);
  const got = await rows(await list(a, pdId, orgH(org)));
  assert.deepEqual(got.map((x) => x.id), ['cm_a1', 'cm_a2', 'cm_b', 'cm_c']);
  assert.deepEqual(got[0], {
    id: 'cm_a1', targetType: 'day', targetId: pdId, positionMs: null, tag: null, text: 'cm_a1', createdAt: 10, updatedAt: 10,
    author: { userId: a.user.id, name: a.user.name, accountKind: null }, canEdit: true, canDelete: true,
    atMs: null, attributes: [], raceId: null, mentions: [],
  });
});

test('POST: 読めない対象には書けない(404)。他人の private の記録・組織外の動画・作りかけの動画・無い対象', { skip }, async () => {
  const { a, b, c, org, pdId, priv, orgS, pub } = await scene();
  const v = mkVideo(org, a);
  const up = mkVideo(org, a, { status: 'uploading' });
  const failed = mkVideo(org, a, { status: 'failed' });
  const before = nComments();
  const cases = [
    [b, 'session', priv, orgH(org)], // 他人の private の記録
    [c, 'session', orgS, undefined], // 組織の外から組織の記録
    [c, 'video', v.id, undefined], // 組織の外から動画
    [b, 'video', up.id, orgH(org)], // アップロード中
    [b, 'video', failed.id, orgH(org)], // 失敗
    [b, 'session', 'no-such-session', orgH(org)],
    [b, 'video', 'no-such-video', orgH(org)],
    [b, 'day', 'pd_no_such_day', orgH(org)],
  ];
  for (const [u, t, id, hd] of cases) {
    const r = await post(u, { targetType: t, targetId: id, text: 'x', ...(t === 'video' ? { positionMs: 1 } : {}) }, hd);
    assert.equal(r.status, 404, `${t} ${id}`);
    assert.equal((await r.json()).error.code, 'not_found');
  }
  assert.equal(nComments(), before);
  // 公開の記録と、それを含む日には、組織の外の人も書ける(読める対象だから)。組織の ID は記録の組織。
  const r = await post(c, { targetType: 'session', targetId: pub, text: '公開の記録へ' });
  assert.equal(r.status, 201);
  assert.equal(h.db.prepare('SELECT org_id FROM comments WHERE id = ?').get((await r.json()).id).org_id, org.id);
  // 練習日そのものへは書けない(公開の記録があって練習日が見えるだけで、チーム内の話の場所だから)
  assert.equal((await post(c, { targetType: 'day', targetId: pdId, text: '日へ' })).status, 404);
  assert.equal((await post(b, { targetType: 'day', targetId: pdId, text: '日へ' }, orgH(org))).status, 201); // 部員は書ける
});

test('名前: 部員には旧名簿の名前、組織の外の人には表示名(名簿の名前を組織の外に出さない)', { skip }, async () => {
  const { a, b, c, org, pdId, orgS, pub } = await scene();
  const cm = await (await post(a, { targetType: 'session', targetId: pub, text: 'a' }, orgH(org))).json();
  // a に旧名簿の氏名を結び付ける(組織の記録の旧所有者名。合成の名前)
  h.db.prepare('UPDATE rec_sessions SET legacy_owner_name = ? WHERE id = ?').run('旧名テスト', orgS);
  assert.equal(h.accounts.legacyNameOfMember(org.id, a.user.id), '旧名テスト');
  const nameFor = async (u, headers) => (await rows(await list(u, pdId, headers))).find((x) => x.id === cm.id).author.name;
  assert.equal(await nameFor(b, orgH(org)), '旧名テスト');
  assert.equal(await nameFor(c), a.user.name);
});

test('PATCH: 本人だけが text・tag を直せる。tag は null で消せる。ほかの人は 403、読めない人は 404', { skip }, async () => {
  const { a, b, c, org, orgS } = await scene();
  const cm = await (await post(b, { targetType: 'session', targetId: orgS, text: '最初', tag: 'issue' }, orgH(org))).json();
  const r = await patch(b, cm.id, { text: '直した' }, orgH(org));
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.text, '直した'); assert.equal(j.tag, 'issue'); assert.equal(j.updatedAt, clock); assert.equal(j.canEdit, true);
  assert.equal((await (await patch(b, cm.id, { tag: null }, orgH(org))).json()).tag, null);
  assert.equal((await (await patch(b, cm.id, { text: 'また', tag: 'good' }, orgH(org))).json()).tag, 'good');
  assert.equal(h.db.prepare('SELECT text FROM comments WHERE id = ?').get(cm.id).text, 'また');
  // 管理者でも他人のコメントは直せない
  const f = await patch(a, cm.id, { text: 'x' }, orgH(org));
  assert.equal(f.status, 403);
  assert.equal((await f.json()).error.code, 'forbidden');
  // 組織の外は存在を明かさない
  assert.equal((await patch(c, cm.id, { text: 'x' })).status, 404);
  assert.equal((await patch(b, 'cm_nothing', { text: 'x' }, orgH(org))).status, 404);
  // 不正な入力は 422 で変えない
  for (const bad of [{}, { text: '' }, { text: '  ' }, { text: 'a'.repeat(1001) }, { tag: 'x' }, { text: 5 }]) {
    assert.equal((await patch(b, cm.id, bad, orgH(org))).status, 422, JSON.stringify(bad));
  }
  assert.equal(h.db.prepare('SELECT text FROM comments WHERE id = ?').get(cm.id).text, 'また');
});

test('DELETE: 本人か、その組織の管理者。ほかの部員は 403、読めない人は 404', { skip }, async () => {
  const { a, b, c, org, orgS, pdId } = await scene();
  const mk = async (u, text) => (await (await post(u, { targetType: 'session', targetId: orgS, text }, orgH(org))).json());
  const fromB = await mk(b, 'bの'); const fromA = await mk(a, 'aの'); const fromB2 = await mk(b, 'bの2');
  // 一覧の canEdit・canDelete は、見ている人に合わせて出る
  const asB = Object.fromEntries((await rows(await list(b, pdId, orgH(org)))).map((x) => [x.id, [x.canEdit, x.canDelete]]));
  assert.deepEqual(asB, { [fromB.id]: [true, true], [fromA.id]: [false, false], [fromB2.id]: [true, true] });
  const asA = Object.fromEntries((await rows(await list(a, pdId, orgH(org)))).map((x) => [x.id, [x.canEdit, x.canDelete]]));
  assert.deepEqual(asA, { [fromB.id]: [false, true], [fromA.id]: [true, true], [fromB2.id]: [false, true] });

  const f = await del(b, fromA.id, orgH(org));
  assert.equal(f.status, 403);
  assert.equal((await f.json()).error.code, 'forbidden');
  assert.equal((await del(c, fromA.id)).status, 404);
  assert.equal((await del(b, 'cm_nothing', orgH(org))).status, 404);
  assert.equal((await del(b, fromB.id, orgH(org))).status, 204); // 本人
  assert.equal((await del(a, fromB2.id, orgH(org))).status, 204); // 管理者
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM comments WHERE id IN (?, ?)').get(fromB.id, fromB2.id).n, 0);
  assert.equal((await del(b, fromB.id, orgH(org))).status, 404); // もう無い
  assert.equal((await del(a, fromA.id, orgH(org))).status, 204);
});

test('PATCH・DELETE: 個人の練習日のコメントは、管理者の概念が無く本人だけが消せる', { skip }, async () => {
  const u = h.mkUser(); const other = h.mkUser();
  const { s } = await h.recordFull(u, { visibility: 'public' });
  const mine = await (await post(u, { targetType: 'session', targetId: s.id, text: 'mine' })).json();
  const theirs = await (await post(other, { targetType: 'session', targetId: s.id, text: 'theirs' })).json();
  assert.equal((await del(u, theirs.id)).status, 403); // 持ち主でも他人のコメントは消せない(組織の管理者ではない)
  assert.equal((await del(other, mine.id)).status, 403);
  assert.equal((await del(other, theirs.id)).status, 204);
  assert.equal((await del(u, mine.id)).status, 204);
});

test('PATCH・DELETE: 対象が読めなくなったら、書いた本人でも 404(記録を private にされた・組織を抜けた)', { skip }, async () => {
  const { a, b, org, orgS } = await scene();
  const cm = await (await post(b, { targetType: 'session', targetId: orgS, text: 'x' }, orgH(org))).json();
  // 記録の持ち主が private に変える
  assert.equal((await h.call('PATCH', `/api/sessions/${orgS}`, a.tok, { visibility: 'private' }, orgH(org))).status, 200);
  assert.equal((await patch(b, cm.id, { text: 'y' }, orgH(org))).status, 404);
  assert.equal((await del(b, cm.id, orgH(org))).status, 404);
  assert.equal(h.db.prepare('SELECT text FROM comments WHERE id = ?').get(cm.id).text, 'x');
  assert.equal((await del(a, cm.id, orgH(org))).status, 204); // 読める管理者(持ち主)は消せる
});

test('POST: 書き込みの間に主体が退会したら 401(退会後に書き戻さない)', { skip }, async () => {
  const { org, pdId } = await scene();
  const u = h.mkUser();
  h.accounts.linkMember({ orgId: org.id, userId: u.user.id, rosterId: null, now: clock });
  const before = nComments();
  // 本文を送りきる前に退会した状況を作る: ヘッダだけ送って本文を保留し、その間に退会させる。
  const url = new URL(`${h.base}/api/comments`);
  const { request } = await import('node:http');
  const status = await new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: { authorization: `Bearer ${u.tok}`, 'content-type': 'application/json', ...orgH(org) } }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.write('{"targetType":"day",');
    setTimeout(() => {
      h.accounts.markUserDeleted(u.user.id, clock);
      req.end(`"targetId":"${pdId}","text":"遅れて届いた"}`);
    }, 50);
  });
  assert.equal(status, 401);
  assert.equal(nComments(), before);
});

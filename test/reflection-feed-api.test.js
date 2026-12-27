// test/reflection-feed-api.test.js — 反省の一覧 GET /api/me/reflection-feed: 含めるもの・読める範囲・絞り込み・ページ。合成データのみ。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, clock, T0 } from './helpers/apiHarness.js';

let h;
before(async () => { if (!skip) h = await startApi(); });
after(async () => { if (h) await h.close(); });

const orgH = (org) => ({ 'x-sailviz-org': org.id });
const json = async (r, status = 200) => { assert.equal(r.status, status, await r.clone().text()); return r.json(); };
const feedRes = (u, query = '', headers, t = h) => t.call('GET', `/api/me/reflection-feed${query}`, u?.tok, undefined, headers);
const feed = async (u, query = '', headers, t = h) => json(await feedRes(u, query, headers, t));
const ids = async (u, query = '') => (await feed(u, query)).items.map((x) => x.id);
const post = async (u, body, headers, t = h) => json(await t.call('POST', '/api/comments', u.tok, body, headers), 201);

let vseq = 0;
const mkVideo = (org, uploader, over = {}) => {
  vseq += 1;
  return h.videos.create({
    id: `fvid_${vseq}`, orgId: org.id, practiceDate: '2026-10-26', uploaderUserId: uploader.user.id, originalName: `f${vseq}.mov`,
    recordedAt: T0 + vseq, durationS: 60, sizeBytes: 100, storage: 'r2', r2Key: `videos/${org.id}/f${vseq}.mp4`, status: 'ready', createdAt: 0, ...over,
  });
};
const mkRace = (org, by, visibility = 'org') => h.races.insert({ name: 'テストレース', startsAt: T0, venue: null, venueLat: null, venueLon: null, className: null, finishLine: null, visibility, orgId: org.id, createdByUserId: by.user.id, now: clock });
let cseq = 0;
// 時刻を指定して直接入れる(並び順・ページのテスト用)。id は時刻順と無関係に連番。
const put = (by, org, targetType, targetId, over = {}) => {
  cseq += 1;
  return h.comments.insert({ id: `cm_f${String(cseq).padStart(5, '0')}`, orgId: org?.id ?? null, targetType, targetId, text: `c${cseq}`, authorUserId: by.user.id, now: clock, ...over });
};

// 組織(a が管理者、b・c が部員)と、その日の組織公開の記録。
async function scene(extra = { visibility: 'org' }) {
  const a = h.mkUser(); const b = h.mkUser(); const c = h.mkUser();
  const org = h.mkOrg(a, b, c);
  const { s, fin } = await h.recordFull(a, extra, orgH(org));
  return { a, b, c, org, hd: orgH(org), pdId: fin.attachedTo.id, sid: s.id };
}

test('含めるのは、自分がメンションされたもの・メンションの無い自分のもの・自分の note', { skip }, async () => {
  const { a, b, c, org, hd, pdId, sid } = await scene();
  const v = mkVideo(org, c);
  const toMe = await post(a, { targetType: 'day', targetId: pdId, text: 'me へ', mentions: [b.user.id] }, hd);
  const toMeAndOther = await post(c, { targetType: 'session', targetId: sid, text: '2 人へ', mentions: [c.user.id, b.user.id] }, hd);
  const selfMention = await post(b, { targetType: 'day', targetId: pdId, text: '自分を指す', mentions: [b.user.id] }, hd);
  const ownDay = await post(b, { targetType: 'day', targetId: pdId, text: '自分の日' }, hd);
  const ownSession = await post(b, { targetType: 'session', targetId: sid, text: '自分の記録' }, hd);
  const ownVideo = await post(b, { targetType: 'video', targetId: v.id, positionMs: 0, text: '自分の動画' }, hd);
  const note = await post(b, { targetType: 'note', text: '反省' }, hd);
  // 含めないもの
  await post(a, { targetType: 'day', targetId: pdId, text: '宛先なしの他人' }, hd);
  await post(a, { targetType: 'day', targetId: pdId, text: '他人宛て', mentions: [c.user.id] }, hd);
  await post(b, { targetType: 'day', targetId: pdId, text: '自分が他人宛て', mentions: [a.user.id] }, hd);
  await post(a, { targetType: 'note', text: '他人の note' }, hd);

  const got = await ids(b);
  assert.deepEqual([...got].sort(), [toMe, toMeAndOther, selfMention, ownDay, ownSession, ownVideo, note].map((x) => x.id).sort());
});

test('1 件はコメントの形に day と race を足したもの', { skip }, async () => {
  const { a, b, org, hd, pdId, sid } = await scene();
  const race = mkRace(org, a);
  const v = mkVideo(org, a);
  const day = { id: pdId, orgId: org.id, date: '2026-10-26' };
  const d = put(a, org, 'day', pdId, { raceId: race.id, atMs: T0 + 5, attributes: ['upwind'], mentions: [b.user.id], now: 40 });
  const s = put(b, org, 'session', sid, { now: 30 });
  const vc = put(b, org, 'video', v.id, { positionMs: 5, now: 20 });
  const n = put(b, null, 'note', b.user.id, { now: 10 });
  const r = await feed(b, '', hd);
  assert.equal(r.nextCursor, null);
  assert.deepEqual(r.items.map((x) => x.id), [d.id, s.id, vc.id, n.id]);
  assert.deepEqual(r.items[0], {
    id: d.id, targetType: 'day', targetId: pdId, positionMs: null, tag: null, text: d.text, createdAt: 40, updatedAt: 40,
    author: { userId: a.user.id, name: a.user.name, accountKind: null }, canEdit: false, canDelete: false,
    atMs: T0 + 5, attributes: ['upwind'], raceId: race.id, mentions: [{ userId: b.user.id, name: b.user.name }],
    day, race: { id: race.id, name: 'テストレース' },
  });
  assert.deepEqual(r.items.slice(1).map((x) => [x.day, x.race]), [[day, null], [day, null], [null, null]]);
  assert.equal(r.items[1].canEdit, true);
});

test('レース記録(練習日なし)のコメントと個人の練習日も出せる', { skip }, async () => {
  const u = h.mkUser();
  const race = await h.recordFull(u, { kind: 'race' });
  const own = await h.recordFull(u, { visibility: 'private' });
  const inRace = put(u, null, 'session', race.s.id, { now: 2 });
  const inDay = put(u, null, 'day', own.fin.attachedTo.id, { now: 1 });
  const r = await feed(u);
  assert.deepEqual(r.items.map((x) => [x.id, x.day]), [[inRace.id, null], [inDay.id, { id: own.fin.attachedTo.id, orgId: null, date: '2026-10-26' }]]);
});

test('所属する全部の組織の分が出る(表示中の組織では絞らない)', { skip }, async () => {
  const one = await scene(); const two = await scene();
  h.accounts.linkMember({ orgId: two.org.id, userId: one.b.user.id, rosterId: null, now: clock });
  const x = put(one.b, one.org, 'day', one.pdId, { now: 2 });
  const y = put(one.b, two.org, 'day', two.pdId, { now: 1 });
  assert.deepEqual((await feed(one.b, '', one.hd)).items.map((i) => i.id), [x.id, y.id]);
});

test('退部したら、その組織のコメントは消える(自分の note は残る)。記録が非公開になっても消える', { skip }, async () => {
  const { a, b, hd, org, pdId, sid } = await scene();
  const inDay = await post(a, { targetType: 'day', targetId: pdId, text: 'x', mentions: [b.user.id] }, hd);
  const inSession = await post(a, { targetType: 'session', targetId: sid, text: 'y', mentions: [b.user.id] }, hd);
  const note = await post(b, { targetType: 'note', text: 'n' }, hd);
  assert.equal((await ids(b)).length, 3);
  await json(await h.call('PATCH', `/api/sessions/${sid}`, a.tok, { visibility: 'private' }, hd));
  assert.deepEqual((await ids(b)).sort(), [inDay.id, note.id].sort());
  assert.ok((await ids(a)).length === 0); // a は他人宛てしか書いていない
  assert.equal(inSession.targetType, 'session');
  h.accounts.unlinkMember(org.id, b.user.id);
  assert.deepEqual(await ids(b), [note.id]);
});

test('ブロックした人のコメントと、ブロックした人の動画へのコメントは出ない', { skip }, async () => {
  const { a, b, c, org, hd, pdId } = await scene();
  const theirs = mkVideo(org, a); const mine = mkVideo(org, b);
  await post(a, { targetType: 'day', targetId: pdId, text: 'a から', mentions: [b.user.id] }, hd);
  await post(b, { targetType: 'video', targetId: theirs.id, positionMs: 0, text: 'a の動画へ' }, hd);
  const onMine = await post(b, { targetType: 'video', targetId: mine.id, positionMs: 0, text: '自分の動画へ' }, hd);
  const fromC = await post(c, { targetType: 'day', targetId: pdId, text: 'c から', mentions: [b.user.id] }, hd);
  assert.equal((await ids(b)).length, 4);
  await json(await h.call('POST', '/api/blocks', b.tok, { targetType: 'video', targetId: theirs.id }, hd), 201);
  assert.deepEqual((await ids(b)).sort(), [onMine.id, fromC.id].sort());
});

test('attribute で保存値を絞り込む(rig・upwind・reach・downwind・tactics)', { skip }, async () => {
  const { b, org, pdId } = await scene();
  const mk = (attributes, now) => put(b, org, 'day', pdId, { attributes, now }).id;
  const rig = mk(['rig'], 50); const up = mk(['upwind'], 40); const reach = mk(['reach'], 35); const down = mk(['downwind'], 30);
  const both = mk(['rig', 'tactics'], 20); const none = mk([], 10);
  assert.deepEqual(await ids(b), [rig, up, reach, down, both, none]);
  assert.deepEqual(await ids(b, '?attribute=rig'), [rig, both]);
  assert.deepEqual(await ids(b, '?attribute=upwind'), [up]);
  assert.deepEqual(await ids(b, '?attribute=reach'), [reach]);
  assert.deepEqual(await ids(b, '?attribute=downwind'), [down]);
  assert.deepEqual(await ids(b, '?attribute=tactics'), [both]);
  assert.deepEqual(await ids(b, '?attribute='), [rig, up, reach, down, both, none]);
  const paged = await feed(b, '?attribute=rig&limit=1');
  assert.deepEqual((await feed(b, `?attribute=rig&limit=1&cursor=${encodeURIComponent(paged.nextCursor)}`)).items.map((x) => x.id), [both]);
});

const allPages = async (u, limit) => {
  const pages = [];
  let cursor = null;
  do {
    const r = await feed(u, `?limit=${limit}${cursor == null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`);
    pages.push(r.items.map((x) => x.id));
    cursor = r.nextCursor;
    assert.ok(pages.length < 100, '終わらない');
  } while (cursor != null);
  return pages;
};

test('同じミリ秒の複数のコメントがページ境界にあっても、抜けも重複もない(新しい順。同時刻は id の降順)', { skip }, async () => {
  const { b, org, pdId } = await scene();
  const made = [];
  for (let i = 0; i < 3; i++) made.push(put(b, org, 'day', pdId, { now: 100 }));
  for (let i = 0; i < 4; i++) made.push(put(b, org, 'day', pdId, { now: 200 }));
  made.push(put(b, org, 'day', pdId, { now: 50 }));
  const want = [...made].sort((x, y) => y.createdAt - x.createdAt || (x.id < y.id ? 1 : -1)).map((x) => x.id);
  const pages = await allPages(b, 2);
  assert.deepEqual(pages.flat(), want);
  assert.deepEqual(pages.map((p) => p.length), [2, 2, 2, 2]);
  assert.deepEqual((await feed(b, '?limit=8')).nextCursor, null); // ちょうど尽きるときは続きなし
});

test('limit は既定 30・上限 100', { skip }, async () => {
  const { b, org, pdId } = await scene();
  for (let i = 0; i < 105; i++) put(b, org, 'day', pdId, { now: 1000 + i });
  assert.equal((await feed(b)).items.length, 30);
  const big = await feed(b, '?limit=1000');
  assert.equal(big.items.length, 100);
  assert.notEqual(big.nextCursor, null);
  assert.equal((await feed(b, `?limit=100&cursor=${encodeURIComponent(big.nextCursor)}`)).items.length, 5);
});

test('読めないコメントが多く挟まっても、limit 件たまるか尽きるまで続きを読む', { skip }, async () => {
  const { a, b, org, hd, pdId, sid } = await scene();
  const readable = [];
  readable.push(put(b, org, 'day', pdId, { now: 9000 }).id);
  for (let i = 0; i < 250; i++) put(b, org, 'session', sid, { now: 5000 + i });
  for (let i = 0; i < 3; i++) readable.push(put(b, org, 'day', pdId, { now: 100 - i }).id);
  await json(await h.call('PATCH', `/api/sessions/${sid}`, a.tok, { visibility: 'private' }, hd));
  const first = await feed(b, '?limit=2');
  assert.deepEqual(first.items.map((x) => x.id), readable.slice(0, 2));
  assert.deepEqual((await allPages(b, 2)).flat(), readable);
});

test('消えたレース・読めないレース・ブロックした人のレースは race が null', { skip }, async () => {
  const { a, b, org, hd, pdId } = await scene();
  const other = h.mkOrg(h.mkUser());
  const gone = mkRace(org, a); const foreign = mkRace(other, a); const blocked = mkRace(org, a, 'public');
  const g = put(b, org, 'day', pdId, { raceId: gone.id, now: 30 });
  const f = put(b, org, 'day', pdId, { raceId: foreign.id, now: 20 });
  const k = put(b, org, 'day', pdId, { raceId: blocked.id, now: 10 });
  const races = async () => (await feed(b)).items.map((x) => [x.id, x.race?.id ?? null]);
  assert.deepEqual(await races(), [[g.id, gone.id], [f.id, null], [k.id, blocked.id]]);
  assert.equal((await h.call('DELETE', `/api/races/${gone.id}`, a.tok, undefined, hd)).status, 204);
  await json(await h.call('POST', '/api/blocks', b.tok, { targetType: 'race', targetId: blocked.id }, hd), 201);
  assert.deepEqual(await races(), [[g.id, null], [f.id, null], [k.id, null]]);
});

test('note はほかの人のどの API にも出ない(一覧・件数・共有・反省の一覧)', { skip }, async () => {
  const { a, b, hd, pdId } = await scene();
  const note = await post(b, { targetType: 'note', text: '自分だけの反省' }, hd);
  assert.deepEqual(await ids(a), []);
  const list = await json(await h.call('GET', `/api/comments?dayId=${pdId}`, a.tok, undefined, hd));
  assert.equal(list.comments.some((c) => c.id === note.id), false);
  const days = await json(await h.call('GET', '/api/practice-days?scope=org', a.tok, undefined, hd));
  assert.equal(days.find((d) => d.id === pdId).commentCount, 0);
  const share = await json(await h.call('POST', '/api/shares', b.tok, { practiceDayId: pdId, permission: 'comment' }, hd), 201);
  const guest = h.mkUser();
  const { shareId } = await json(await h.call('POST', '/api/shares/open', guest.tok, { token: share.token }));
  const detail = await json(await h.call('GET', `/api/shared-practice/${shareId}`, guest.tok));
  assert.equal(JSON.stringify(detail).includes('自分だけの反省'), false);
  assert.deepEqual(await ids(guest), []);
});

test('一覧は風軸・航跡の解析を呼ばない', { skip }, async () => {
  let calls = 0;
  const t = await startApi();
  try {
    const u = t.mkUser();
    const org = t.mkOrg(u);
    const { s, fin } = await t.recordFull(u, { visibility: 'org' }, orgH(org));
    t.comments.insert({ orgId: org.id, targetType: 'session', targetId: s.id, text: 'x', authorUserId: u.user.id, now: 1, atMs: T0 + 1000 });
    t.comments.insert({ orgId: org.id, targetType: 'day', targetId: fin.attachedTo.id, text: 'y', authorUserId: u.user.id, now: 2, atMs: T0 + 1000 });
    // 走りの判定(と地図の解析)は航跡とマークを読む。一覧はどちらも読まない
    t.sessions.track = () => { calls += 1; throw new Error('航跡を読んだ'); };
    t.sessions.marksOf = () => { calls += 1; throw new Error('マークを読んだ'); };
    assert.equal((await feed(u, '', orgH(org), t)).items.length, 2);
    assert.equal(calls, 0);
  } finally { await t.close(); }
});

test('未ログインは 401、所属外の組織は 403、不正な attribute・limit・cursor は 422', { skip }, async () => {
  const { a, hd } = await scene();
  assert.equal((await feedRes(null)).status, 401);
  assert.equal((await h.call('GET', '/api/me/reflection-feed', 'shared-secret')).status, 401);
  const stranger = h.mkUser();
  assert.equal((await feedRes(stranger, '', hd)).status, 403);
  for (const q of ['attribute=wind', 'limit=0', 'limit=-1', 'limit=x', 'limit=1.5', 'cursor=x', 'cursor=12', 'cursor=:cm_x', 'cursor=1:']) {
    const r = await feedRes(a, `?${q}`, hd);
    assert.equal(r.status, 422, q);
    assert.equal((await r.json()).error.code, 'invalid_input');
  }
  assert.deepEqual(await feed(a, '', hd), { items: [], nextCursor: null });
});

// test/comments-domain.test.js — コメント・通報の入力検証と、練習日・記録・動画を読めるかの判定(016。純関数)。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateCommentCreate, validateCommentPatch, validateReport, canEditComment, canDeleteComment,
  canReadVideo, canReadSession, readableInDay, canReadRace, boatCount, venueCenter,
  REPORT_REASON_MAX,
} from '../server/domain/comments.js';
import { anonymous, user, legacySharedPrincipal } from '../server/domain/policy.js';

const ok = (r) => { assert.equal(r.ok, true, JSON.stringify(r)); return r.value; };
const ng = (r) => { assert.equal(r.ok, false); assert.equal(typeof r.message, 'string'); assert.ok(r.message.length > 0); };

// ---- 入力の検証 ----

test('validateCommentCreate: 練習日・記録は positionMs なし、動画は positionMs 必須', () => {
  assert.deepEqual(ok(validateCommentCreate({ targetType: 'day', targetId: 'pd_1', text: 'よい練習' })),
    { targetType: 'day', targetId: 'pd_1', positionMs: null, tag: null, text: 'よい練習' });
  assert.deepEqual(ok(validateCommentCreate({ targetType: 'session', targetId: 's1', text: 'a', tag: 'issue', positionMs: null })),
    { targetType: 'session', targetId: 's1', positionMs: null, tag: 'issue', text: 'a' });
  assert.deepEqual(ok(validateCommentCreate({ targetType: 'video', targetId: 'v1', positionMs: 0, tag: 'good', text: 'a' })),
    { targetType: 'video', targetId: 'v1', positionMs: 0, tag: 'good', text: 'a' });
  // 動画で positionMs が無い・負・小数・文字列・24 時間超は不可
  for (const p of [undefined, null, -1, 1.5, '100', NaN, 86_400_001]) ng(validateCommentCreate({ targetType: 'video', targetId: 'v1', positionMs: p, text: 'a' }));
  assert.equal(ok(validateCommentCreate({ targetType: 'video', targetId: 'v1', positionMs: 86_400_000, text: 'a' })).positionMs, 86_400_000);
  // 動画以外に positionMs を付けたら不可
  for (const t of ['day', 'session']) ng(validateCommentCreate({ targetType: t, targetId: 'x', positionMs: 0, text: 'a' }));
});

test('validateCommentCreate: 本文は 1〜1000 字(空白だけは不可)、tag・targetType・targetId・本体の形', () => {
  const base = { targetType: 'day', targetId: 'pd_1' };
  assert.equal(ok(validateCommentCreate({ ...base, text: 'a'.repeat(1000) })).text.length, 1000);
  for (const t of ['', ' ', '\n\t', 'a'.repeat(1001), 5, null, undefined, ['a']]) ng(validateCommentCreate({ ...base, text: t }));
  for (const tag of ['bad', 'GOOD', '', 1, true, []]) ng(validateCommentCreate({ ...base, text: 'a', tag }));
  assert.equal(ok(validateCommentCreate({ ...base, text: 'a', tag: null })).tag, null);
  for (const t of ['race', 'comment', '', 'Day', undefined, 3]) ng(validateCommentCreate({ ...base, targetType: t, text: 'a' }));
  for (const id of ['', undefined, null, 5, ['x'], 'x'.repeat(201)]) ng(validateCommentCreate({ ...base, targetId: id, text: 'a' }));
  for (const b of [null, undefined, [], 'x', 5]) ng(validateCommentCreate(b));
});

test('validateCommentPatch: text・tag を送ったキーだけ検証。tag は null で消せる。空の更新は不可', () => {
  assert.deepEqual(ok(validateCommentPatch({ text: 'b' })), { text: 'b' });
  assert.deepEqual(ok(validateCommentPatch({ tag: null })), { tag: null });
  assert.deepEqual(ok(validateCommentPatch({ text: 'b', tag: 'issue' })), { text: 'b', tag: 'issue' });
  ng(validateCommentPatch({}));
  ng(validateCommentPatch({ positionMs: 5 })); // 位置は変えられない(キーは無視されて空の更新になる)
  for (const t of ['', '  ', 'a'.repeat(1001), 3, null]) ng(validateCommentPatch({ text: t }));
  for (const tag of ['x', '', 0]) ng(validateCommentPatch({ tag }));
  for (const b of [null, [], 'x']) ng(validateCommentPatch(b));
});

test('validateReport: 対象は race・video・comment、理由は 1〜500 字', () => {
  assert.deepEqual(ok(validateReport({ targetType: 'race', targetId: 'r1', reason: '不適切' })), { targetType: 'race', targetId: 'r1', reason: '不適切' });
  assert.equal(ok(validateReport({ targetType: 'comment', targetId: 'c1', reason: 'a'.repeat(REPORT_REASON_MAX) })).reason.length, 500);
  ok(validateReport({ targetType: 'video', targetId: 'v1', reason: 'x' }));
  for (const r of ['', '  ', 'a'.repeat(501), 3, null, undefined]) ng(validateReport({ targetType: 'race', targetId: 'r1', reason: r }));
  for (const t of ['day', 'session', '', undefined]) ng(validateReport({ targetType: t, targetId: 'r1', reason: 'x' }));
  for (const id of ['', undefined, 9]) ng(validateReport({ targetType: 'race', targetId: id, reason: 'x' }));
  ng(validateReport(null));
});

// ---- 本人・管理者 ----

test('canEditComment は書いた本人だけ、canDeleteComment は本人か、その組織の管理者', () => {
  const c = { authorUserId: 'u1', orgId: 'o1' };
  assert.equal(canEditComment(user('u1', ['o1'], 'o1'), c), true);
  assert.equal(canEditComment(user('u2', ['o1'], 'o1'), c), false);
  assert.equal(canEditComment(anonymous(), c), false);
  assert.equal(canEditComment(legacySharedPrincipal({ orgId: 'o1', canWrite: true }), c), false);
  assert.equal(canEditComment({ ...user('u1', ['o1'], 'o1'), orgForbidden: true }, c), false);
  assert.equal(canDeleteComment(user('u1', ['o1'], 'o1'), c, { isOrgAdmin: false }), true);
  assert.equal(canDeleteComment(user('u2', ['o1'], 'o1'), c, { isOrgAdmin: false }), false);
  assert.equal(canDeleteComment(user('u2', ['o1'], 'o1'), c, { isOrgAdmin: true }), true);
  assert.equal(canDeleteComment(user('u2', ['o1'], 'o1'), c), false);
  assert.equal(canDeleteComment(anonymous(), c, { isOrgAdmin: true }), false);
  assert.equal(canDeleteComment({ ...user('u2', ['o1'], 'o1'), orgForbidden: true }, c, { isOrgAdmin: true }), false);
});

// ---- 読めるか(練習日・記録・動画) ----

const OWNER = user('u_owner', ['o1'], 'o1');
const MEMBER = user('u_member', ['o1'], 'o1');
const OTHER_ORG = user('u_other', ['o2'], 'o2');
const LONER = user('u_loner', [], null);
const sess = (id, visibility, over = {}) => ({
  row: { id, status: 'finalized', boat_no: id, ...over.row },
  target: { kind: 'session', visibility, ownerId: 'u_owner', crewIds: [], orgId: 'o1', ...over.target },
});
const orgDay = { id: 'pd1', org_id: 'o1', owner_user_id: null, date: '2026-10-26' };
const ownDay = { id: 'pd2', org_id: null, owner_user_id: 'u_owner', date: '2026-10-26' };
const vid = (id, over = {}) => ({ id, orgId: 'o1', status: 'ready', ...over });
const ids = (rows) => rows.map((r) => r.id);

test('readableInDay: 記録は policy の規則(private は本人だけ、org は組織の部員、public は誰でも)', () => {
  const parts = { day: orgDay, sessions: [sess('p', 'private'), sess('o', 'org'), sess('u', 'public')], reflections: [], videos: [] };
  assert.deepEqual(ids(readableInDay(OWNER, parts).sessions), ['p', 'o', 'u']);
  assert.deepEqual(ids(readableInDay(MEMBER, parts).sessions), ['o', 'u']);
  assert.deepEqual(ids(readableInDay(OTHER_ORG, parts).sessions), ['u']);
  assert.deepEqual(ids(readableInDay(LONER, parts).sessions), ['u']);
  assert.deepEqual(ids(readableInDay(anonymous(), parts).sessions), ['u']);
  // 乗員は private でも読める
  const crew = sess('c', 'private', { target: { crewIds: ['u_member'] } });
  assert.deepEqual(ids(readableInDay(MEMBER, { ...parts, sessions: [crew] }).sessions), ['c']);
  // 確定していない記録は読めない
  const rec = sess('r', 'public', { row: { status: 'receiving' } });
  assert.equal(readableInDay(OWNER, { ...parts, sessions: [rec] }).sessions.length, 0);
  assert.equal(canReadSession(OWNER, rec), false);
  assert.equal(canReadSession(MEMBER, sess('x', 'org')), true);
});

test('readableInDay: 見える中身が無い器は、組織の部員と組織なしの器の持ち主にだけ見える', () => {
  const priv = { day: orgDay, sessions: [sess('p', 'private')], reflections: [], videos: [] };
  assert.equal(readableInDay(OTHER_ORG, priv), null);
  assert.equal(readableInDay(LONER, priv), null);
  assert.equal(readableInDay(anonymous(), priv), null);
  assert.deepEqual(readableInDay(MEMBER, priv), { day: orgDay, sessions: [], reflections: [], videos: [], dayComments: true });
  const own = { day: ownDay, sessions: [sess('p', 'private', { target: { orgId: null } })], reflections: [], videos: [] };
  assert.deepEqual(readableInDay(MEMBER, own), null); // 他人の組織なしの器
  assert.deepEqual(readableInDay(OWNER, own).sessions.length, 1);
  assert.deepEqual(readableInDay(OWNER, { ...own, sessions: [] }), { day: ownDay, sessions: [], reflections: [], videos: [], dayComments: true });
  // 共有ログイン(組織の設定なし)は何も読めない
  assert.equal(readableInDay(legacySharedPrincipal({ orgId: null, canWrite: true }), { day: orgDay, sessions: [sess('u', 'public')], reflections: [], videos: [] }), null);
});

test('readableInDay: 練習日のコメントを読めるのは、組織の練習日ならその組織の部員、個人の練習日なら持ち主だけ', () => {
  const pub = { day: orgDay, sessions: [sess('u', 'public')], reflections: [], videos: [] };
  // 組織の練習日: 公開の記録があって練習日が見えるだけの人(ほかの組織・組織なし・ログインしていない人)には出さない
  assert.equal(readableInDay(MEMBER, pub).dayComments, true);
  assert.equal(readableInDay(OWNER, pub).dayComments, true);
  for (const outsider of [OTHER_ORG, LONER, anonymous()]) {
    const v = readableInDay(outsider, pub);
    assert.deepEqual(ids(v.sessions), ['u'], '記録は読める');
    assert.equal(v.dayComments, false);
  }
  // 公開の反省だけで練習日が見える人も同じ
  const refl = { day: orgDay, sessions: [], reflections: [{ row: { id: 'c' }, target: { kind: 'reflection', visibility: 'public', ownerId: 'u_owner', orgId: 'o1' } }], videos: [] };
  assert.equal(readableInDay(OTHER_ORG, refl).dayComments, false);
  // 組織の練習日で、別の組織の部員に自分の組織の ID を名乗らせても、部員でなければ false
  assert.equal(readableInDay(LONER, pub).dayComments, false);
  // 個人の練習日: 持ち主だけ。ほかの人は公開の記録があっても練習日のコメントは読めない(組織の部員でも)
  const own = { day: ownDay, sessions: [sess('u', 'public', { target: { orgId: null } })], reflections: [], videos: [] };
  assert.equal(readableInDay(OWNER, own).dayComments, true);
  for (const other of [MEMBER, OTHER_ORG, LONER, anonymous()]) {
    const v = readableInDay(other, own);
    assert.deepEqual(ids(v.sessions), ['u']);
    assert.equal(v.dayComments, false);
  }
  // 共有ログイン(組織の設定なし)・日に属さない記録は、練習日のコメントを読めない
  assert.equal(readableInDay(legacySharedPrincipal({ orgId: 'o1', canWrite: true }), pub).dayComments, false, '組織の設定がある共有ログインも');
  assert.equal(readableInDay(MEMBER, { day: null, sessions: [sess('u', 'public')] }).dayComments, false);
});

test('readableInDay: 反省も同じ規則で絞る', () => {
  const refl = (id, visibility) => ({ row: { id }, target: { kind: 'reflection', visibility, ownerId: 'u_owner', orgId: 'o1' } });
  const parts = { day: orgDay, sessions: [], reflections: [refl('a', 'private'), refl('b', 'org'), refl('c', 'public')], videos: [] };
  assert.deepEqual(ids(readableInDay(MEMBER, parts).reflections), ['b', 'c']);
  assert.deepEqual(ids(readableInDay(OWNER, parts).reflections), ['a', 'b', 'c']);
  assert.deepEqual(ids(readableInDay(OTHER_ORG, parts).reflections), ['c']);
});

test('readableInDay: 動画はその組織の部員だけ。作りかけ・失敗は出さない', () => {
  const videos = [vid('v1'), vid('v2', { status: 'archived' }), vid('v3', { status: 'archiving' }), vid('v4', { status: 'uploading' }), vid('v5', { status: 'failed' })];
  const pub = { day: orgDay, sessions: [sess('u', 'public')], reflections: [], videos };
  assert.deepEqual(ids(readableInDay(MEMBER, pub).videos), ['v1', 'v2', 'v3']);
  assert.deepEqual(ids(readableInDay(OTHER_ORG, pub).videos), []);
  assert.deepEqual(ids(readableInDay(LONER, pub).videos), []);
  assert.deepEqual(ids(readableInDay(anonymous(), pub).videos), []);
  assert.deepEqual(ids(readableInDay(legacySharedPrincipal({ orgId: 'o1', canWrite: true }), pub).videos), []); // ログインアカウントだけ
  assert.equal(canReadVideo(MEMBER, vid('x')), true);
  assert.equal(canReadVideo(MEMBER, vid('x', { orgId: 'o2' })), false);
  assert.equal(canReadVideo(MEMBER, vid('x', { status: 'uploading' })), false);
  assert.equal(canReadVideo({ ...MEMBER, orgForbidden: true }, vid('x')), false);
  assert.equal(canReadVideo(MEMBER, null), false);
  // 個人の練習日に動画は属さない
  assert.deepEqual(readableInDay(OWNER, { day: ownDay, sessions: [], reflections: [], videos: [] }).videos, []);
});

test('readableInDay: 練習日に属さない記録(day が null)は、記録の可読だけを見る', () => {
  const race = sess('rc', 'public', { target: { kind: 'race', orgId: null } });
  assert.deepEqual(ids(readableInDay(LONER, { day: null, sessions: [race] }).sessions), ['rc']);
  assert.equal(readableInDay(MEMBER, { day: null, sessions: [sess('p', 'private')] }), null);
  assert.deepEqual(readableInDay(OWNER, { day: null, sessions: [sess('p', 'private')] }).day, null);
});

test('canReadRace: public はログインした全員、org はその組織の部員だけ(Task 3 が置き換える暫定)', () => {
  const pub = { visibility: 'public', orgId: null };
  const org = { visibility: 'org', orgId: 'o1' };
  assert.equal(canReadRace(LONER, pub), true);
  assert.equal(canReadRace(anonymous(), pub), false);
  assert.equal(canReadRace(MEMBER, org), true);
  assert.equal(canReadRace(OTHER_ORG, org), false);
  assert.equal(canReadRace(LONER, org), false);
  assert.equal(canReadRace(MEMBER, null), false);
  assert.equal(canReadRace(MEMBER, { visibility: 'org', orgId: null }), false); // 組織の無い org は誰も読めない
  assert.equal(canReadRace(MEMBER, { visibility: 'weird', orgId: 'o1' }), false); // 知らない公開範囲は拒否
});

// ---- 一覧の件数 ----

test('boatCount: 読める記録の艇番の種類数(空の艇番・前後の空白・重複は数えない)', () => {
  assert.equal(boatCount([]), 0);
  assert.equal(boatCount([{ boat_no: '4321' }, { boat_no: '4321' }, { boat_no: ' 4321 ' }, { boat_no: '12' }]), 2);
  assert.equal(boatCount([{ boat_no: '' }, { boat_no: '  ' }, { boat_no: null }, {}]), 0);
});

test('venueCenter: 航跡の範囲の外枠の中心(読めない・壊れた範囲は無視)。無ければ null', () => {
  assert.equal(venueCenter([]), null);
  assert.equal(venueCenter([null, undefined, {}, { minLat: 1 }]), null);
  assert.deepEqual(venueCenter([{ minLat: 35.3, maxLat: 35.3004, minLon: 139.48, maxLon: 139.4804 }]), { lat: 35.3002, lon: 139.4802 });
  assert.deepEqual(venueCenter([
    { minLat: 35.3, maxLat: 35.3004, minLon: 139.48, maxLon: 139.4804 },
    { minLat: 35.4, maxLat: 35.5, minLon: 139.6, maxLon: 139.7 },
    null,
  ]), { lat: 35.4, lon: 139.59 });
  // 数でない値・有限でない値は壊れた範囲
  assert.equal(venueCenter([{ minLat: '1', maxLat: 2, minLon: 3, maxLon: 4 }]), null);
  assert.equal(venueCenter([{ minLat: NaN, maxLat: 2, minLon: 3, maxLon: 4 }]), null);
  assert.equal(venueCenter([{ minLat: 0, maxLat: Infinity, minLon: 3, maxLon: 4 }]), null);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placeVideoIcon, chooserCandidates, candidateLabel, videoSpan, dayTrackEntries } from '../src/videoplace.js';

const track = (sessionId, lat) => ({ sessionId, visible: true, points: [{ t: 0, lat, lon: 139 }, { t: 10000, lat: lat + 1, lon: 139 }] });
const tracks = { a: track('a', 35), b: track('b', 36), safe: track('safe', 37) };
const vid = (over = {}) => ({ t: 2000, offsetMs: 3000, target: { sessionId: 'a', confidence: 'high', alsoInShot: [], source: 'auto' }, ...over });

test('high places on target at t+offset, no badge', () => {
  const p = placeVideoIcon(vid(), tracks, 'safe');
  assert.equal(p.sessionId, 'a');
  assert.equal(p.badge, null);
  assert.ok(Math.abs(p.lat - 35.5) < 1e-9); // t+offset = 5000 -> half way
});

test('low has ? badge', () => {
  const p = placeVideoIcon(vid({ target: { sessionId: 'b', confidence: 'low', alsoInShot: ['a'], source: 'auto' } }), tracks, 'safe');
  assert.equal(p.sessionId, 'b');
  assert.equal(p.badge, '?');
});

test('none places on the boat that filmed it (filmedFromSessionId) with ?', () => {
  const none = { sessionId: null, confidence: 'none', alsoInShot: [], source: 'auto' };
  const p = placeVideoIcon(vid({ target: none, filmedFromSessionId: 'b' }), tracks);
  assert.equal(p.sessionId, 'b'); // not the first safety track
  assert.equal(p.badge, '?');
});

test('none without filmedFromSessionId is timeline only (never a random safety boat)', () => {
  const none = { sessionId: null, confidence: 'none', alsoInShot: [], source: 'auto' };
  assert.equal(placeVideoIcon(vid({ target: none, filmedFromSessionId: null }), tracks), null);
  assert.equal(placeVideoIcon(vid({ target: none }), tracks), null);
  assert.equal(placeVideoIcon(vid({ target: none, filmedFromSessionId: 'missing' }), tracks), null);
});

test('target track not loaded returns null (never falls back to another boat)', () => {
  assert.equal(placeVideoIcon(vid({ target: { sessionId: 'gone', confidence: 'high', alsoInShot: [], source: 'auto' } }), tracks, 'safe'), null);
});

test('time outside the target track returns null', () => {
  assert.equal(placeVideoIcon(vid({ t: 99999 }), tracks, 'safe'), null);
});

test('chooserCandidates: low -> alsoInShot + target; none -> all sailing boats', () => {
  const sessions = [
    { id: 'a', role: 'sailing', boatNo: '101' }, { id: 'b', role: 'sailing', boatNo: '202' },
    { id: 'c', role: 'sailing', boatNo: '303' }, { id: 'safe', role: 'safety', boatNo: '' },
  ];
  const low = chooserCandidates({ target: { sessionId: 'b', confidence: 'low', alsoInShot: ['a'] } }, sessions);
  assert.deepEqual(low.map((s) => s.id).sort(), ['a', 'b']);
  const none = chooserCandidates({ target: { sessionId: null, confidence: 'none', alsoInShot: [] } }, sessions);
  assert.deepEqual(none.map((s) => s.id), ['a', 'b', 'c']);
});

test('candidateLabel shows crew names from the API crew shape [{ userId, name }]', () => {
  const label = candidateLabel({ id: 's1', boatNo: '101', crew: [{ userId: 'u1', name: '乗員1' }, { userId: 'u2', name: '乗員2' }] });
  assert.equal(label, '101(乗員1・乗員2)');
  assert.equal(label.includes('[object Object]'), false);
  assert.equal(candidateLabel({ id: 's2', boatNo: '', crew: [] }), 's2');
  assert.equal(candidateLabel({ id: 's3', boatNo: '303', crew: [{ userId: 'u3', name: '' }] }), '303');
});

test('videoSpan shifts both ends of the timeline bar by offsetMs', () => {
  assert.deepEqual(videoSpan({ id: 'x', t: 1000, durationMs: 5000, offsetMs: 300 }), { id: 'x', t: 1300, tEnd: 6300 });
  assert.deepEqual(videoSpan({ id: 'y', t: 1000, durationMs: null, offsetMs: -200 }), { id: 'y', t: 800, tEnd: null });
  assert.deepEqual(videoSpan({ id: 'z', t: 1000, durationMs: 10 }), { id: 'z', t: 1000, tEnd: 1010 });
});

test('dayTrackEntries: 重ね描きはアプリの艇だけ、アイコン配置は Web の艇を含む全艇', () => {
  const pts = (lat) => [{ t: 0, lat, lon: 139 }, { t: 10000, lat: lat + 1, lon: 139 }];
  const sessions = [
    { id: 'web1', role: 'sailing', boatNo: '1111', startedMs: null }, // Web で取り込んだ艇
    { id: 'app1', role: 'sailing', boatNo: '2222', startedMs: 1000 },
    { id: 'appFail', role: 'sailing', boatNo: '3333', startedMs: 2000 }, // 軌跡が取れない
    { id: 'safe', role: 'safety', boatNo: '', startedMs: 3000 },
    { id: 'old', role: 'sailing' }, // startedMs のキーなしも Web 扱い
    null,
  ];
  const tracks = [{ points: pts(35) }, { points: pts(36), tRange: { start: -5, end: 20000 } }, null, { points: pts(37) }, { points: [] }, { points: pts(38) }];
  const palette = ['c0', 'c1', 'c2'];
  const { drawn, bySession } = dayTrackEntries(sessions, tracks, palette);
  assert.deepEqual(drawn.map((e) => e.sessionId), ['app1', 'safe']);
  // 色はアプリの艇の中での順番(取れなかった艇も数える)。Web の艇は描かないので null。
  assert.deepEqual(drawn.map((e) => e.color), ['c0', 'c2']);
  assert.equal(drawn[1].name, '安全艇');
  assert.deepEqual(drawn[0].tRange, { start: -5, end: 20000 });
  assert.deepEqual(Object.keys(bySession).sort(), ['app1', 'safe', 'web1']);
  assert.equal(bySession.web1.color, null);
  assert.equal(bySession.web1.name, '1111');
  assert.deepEqual(bySession.web1.tRange, { start: 0, end: 10000 }); // tRange なしは点の両端
  assert.equal(bySession.app1, drawn[0]);
  // Web の艇を撮影対象にした動画のアイコンは、その艇の軌跡上に置ける。
  const p = placeVideoIcon(vid({ target: { sessionId: 'web1', confidence: 'high', alsoInShot: [], source: 'manual' } }), bySession);
  assert.equal(p.sessionId, 'web1');
  assert.ok(Math.abs(p.lat - 35.5) < 1e-9);
  // 空・不正な入力でも落ちない。
  assert.deepEqual(dayTrackEntries([], []), { drawn: [], bySession: {} });
  assert.deepEqual(dayTrackEntries(null, null), { drawn: [], bySession: {} });
  assert.equal(dayTrackEntries([{ id: 'a', startedMs: 1 }], [{ points: pts(35) }]).drawn[0].color, null); // palette なし
});

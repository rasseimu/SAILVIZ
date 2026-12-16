import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placeVideoIcon, chooserCandidates } from '../src/videoplace.js';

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

test('none with safety track places on safety with ?', () => {
  const p = placeVideoIcon(vid({ target: { sessionId: null, confidence: 'none', alsoInShot: [], source: 'auto' } }), tracks, 'safe');
  assert.equal(p.sessionId, 'safe');
  assert.equal(p.badge, '?');
});

test('none without safety returns null', () => {
  assert.equal(placeVideoIcon(vid({ target: { sessionId: null, confidence: 'none', alsoInShot: [], source: 'auto' } }), tracks, null), null);
  assert.equal(placeVideoIcon(vid({ target: { sessionId: null, confidence: 'none', alsoInShot: [], source: 'auto' } }), tracks, 'missing'), null);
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

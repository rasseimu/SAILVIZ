import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeVideos, canDeleteUploaded, deleteSucceeded, withoutDeleted, normalizeVideoEntry, setVideoTarget, validateVideoTarget, keepManualTargets } from '../src/videolink.js';

const up = (over = {}) => ({
  id: 'v1', originalName: 'IMG_1.MOV', recordedAt: 1000, endAt: 7000, durationS: 6, offsetMs: 500,
  status: 'ready', targetSessionId: 's_a', targetConfidence: 'high', targetSource: 'auto', alsoInShot: ['s_b'], ...over,
});

test('uploaded wins over legacy with same key', () => {
  const out = mergeVideos([{ name: 'IMG_1.MOV', t: 1000, durationMs: 1 }, { name: 'x.mp4', t: 5, durationMs: 2 }], [up()]);
  assert.equal(out.length, 2);
  const m = out.find((v) => v.key[0] === 'IMG_1.MOV');
  assert.equal(m.source, 'uploaded');
  assert.equal(m.id, 'v1');
  assert.equal(m.t, 1000);
  assert.equal(m.durationMs, 6000);
  assert.equal(m.offsetMs, 500);
  assert.deepEqual(m.target, { sessionId: 's_a', confidence: 'high', alsoInShot: ['s_b'], source: 'auto' });
  assert.equal(out.find((v) => v.source === 'legacy').key[0], 'x.mp4');
});

test('uploaded carries filmedFromSessionId; legacy has null', () => {
  const out = mergeVideos([{ name: 'x.mp4', t: 5 }], [up({ filmedFromSessionId: 's_safe' })]);
  assert.equal(out.find((v) => v.source === 'uploaded').filmedFromSessionId, 's_safe');
  assert.equal(out.find((v) => v.source === 'legacy').filmedFromSessionId, null);
  assert.equal(mergeVideos([], [up()])[0].filmedFromSessionId, null);
});

test('legacy without target is none', () => {
  const [v] = mergeVideos([{ name: 'a.mp4', t: 10, durationMs: null }], []);
  assert.deepEqual(v.target, { sessionId: null, confidence: 'none', alsoInShot: [], source: 'auto' });
  assert.equal(v.offsetMs, 0);
});

test('legacy with a manual target is high confidence on that session', () => {
  const [v] = mergeVideos([{ name: 'a.mp4', t: 10, target: { sessionId: 's_z', source: 'manual' } }], []);
  assert.deepEqual(v.target, { sessionId: 's_z', confidence: 'high', alsoInShot: [], source: 'manual' });
});

test('key rounds t like videoKey', () => {
  const out = mergeVideos([{ name: 'a', t: 1000.4 }], [up({ originalName: 'a', recordedAt: 1000 })]);
  assert.equal(out.length, 1);
  assert.equal(out[0].source, 'uploaded');
});

test('normalizeVideoEntry keeps a valid target and drops junk', () => {
  const t = { sessionId: 's1', source: 'manual' };
  assert.deepEqual(normalizeVideoEntry({ id: 'vid0', t: 1, name: 'a', target: t }).target, t);
  assert.deepEqual(normalizeVideoEntry({ id: 'vid0', t: 1, name: 'a', target: { sessionId: null, source: 'manual' } }).target, { sessionId: null, source: 'manual' });
  assert.equal('target' in normalizeVideoEntry({ id: 'vid0', t: 1, name: 'a' }), false);
  assert.equal('target' in normalizeVideoEntry({ id: 'vid0', t: 1, name: 'a', target: 'x' }), false);
});

test('setVideoTarget sets only target on the entry matching [name, t]', () => {
  const cur = [{ id: 'vid0', t: 1, name: 'a', durationMs: 5 }, { id: 'vid1', t: 2, name: 'b', durationMs: 6, extra: 1 }];
  const r = setVideoTarget(cur, { name: 'b', t: 2 }, { sessionId: 's1', source: 'manual' });
  assert.equal(r.updated, true);
  assert.deepEqual(r.videos[0], cur[0]);
  assert.deepEqual(r.videos[1], { ...cur[1], target: { sessionId: 's1', source: 'manual' } });
  assert.equal(cur[1].target, undefined); // 入力は変えない
  assert.equal(setVideoTarget(cur, { name: 'zz', t: 2 }, { sessionId: null, source: 'manual' }).updated, false);
});

test('validateVideoTarget', () => {
  assert.equal(validateVideoTarget({ sessionId: 's', source: 'manual' }), null);
  assert.equal(validateVideoTarget({ sessionId: null, source: 'manual' }), null);
  assert.ok(validateVideoTarget({ sessionId: 3, source: 'manual' }));
  assert.ok(validateVideoTarget({ sessionId: 's', source: 'auto' }));
  assert.ok(validateVideoTarget(null));
});

test('keepManualTargets: an incoming entry without target keeps the stored manual target', () => {
  const stored = [
    { id: 'vid0', name: 'a.mp4', t: 10, durationMs: 1, target: { sessionId: 's_z', source: 'manual' } },
    { id: 'vid1', name: 'b.mp4', t: 20, durationMs: 1, target: { sessionId: null, source: 'manual' } },
  ];
  const incoming = [
    { id: 'vid0', name: 'a.mp4', t: 10.2, durationMs: 1 },                                   // 旧クライアント: target を知らない
    { id: 'vid1', name: 'b.mp4', t: 20, durationMs: 1, target: { sessionId: 's_y', source: 'manual' } }, // 明示の変更は通す
    { id: 'vid2', name: 'c.mp4', t: 30, durationMs: 1 },
  ];
  const out = keepManualTargets(stored, incoming);
  assert.deepEqual(out[0].target, { sessionId: 's_z', source: 'manual' });
  assert.deepEqual(out[1].target, { sessionId: 's_y', source: 'manual' });
  assert.equal('target' in out[2], false);
  assert.equal('target' in incoming[0], false); // 入力は変えない
  assert.equal(keepManualTargets(stored, undefined), undefined);
  assert.deepEqual(keepManualTargets(undefined, incoming), incoming);
});

test('canDelete passes through mergeVideos for uploaded only; legacy never', () => {
  const out = mergeVideos([{ name: 'x.mp4', t: 5 }], [up({ canDelete: true }), up({ id: 'v2', originalName: 'b', canDelete: false }), up({ id: 'v3', originalName: 'c' })]);
  assert.equal(out.find((v) => v.id === 'v1').canDelete, true);
  assert.equal(out.find((v) => v.id === 'v2').canDelete, false);
  assert.equal(out.find((v) => v.id === 'v3').canDelete, false, 'missing means false');
  assert.equal(out.find((v) => v.source === 'legacy').canDelete, undefined);
});

test('canDeleteUploaded: uploaded with canDelete only', () => {
  const [a] = mergeVideos([], [up({ canDelete: true })]);
  const [b] = mergeVideos([], [up({ canDelete: false })]);
  const [l] = mergeVideos([{ name: 'x.mp4', t: 5, canDelete: true }], []);
  assert.equal(canDeleteUploaded(a), true);
  assert.equal(canDeleteUploaded(b), false);
  assert.equal(canDeleteUploaded(l), false);
  assert.equal(canDeleteUploaded(null), false);
});

test('M7: a 404 on delete counts as success (already gone); other errors do not', () => {
  assert.equal(deleteSucceeded(null), true);
  assert.equal(deleteSucceeded(Object.assign(new Error('x'), { status: 404 })), true);
  assert.equal(deleteSucceeded(Object.assign(new Error('x'), { status: 403 })), false);
  assert.equal(deleteSucceeded(new Error('network')), false);
});

test('M8: withoutDeleted drops ids deleted while a load was in flight', () => {
  const list = [{ id: 'a' }, { id: 'b' }];
  assert.deepEqual(withoutDeleted(list, new Set(['a'])), [{ id: 'b' }]);
  assert.deepEqual(withoutDeleted(null, new Set(['a'])), []);
});

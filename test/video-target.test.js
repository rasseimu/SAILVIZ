// test/video-target.test.js — 動画がどの艇を撮っているかの判定(S6.7)。合成データのみ(原点 35.0 / 139.0)。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectTarget, pickSafetySession } from '../server/domain/videoTarget.js';

const CFG = { targetRatio: 1.5, targetMarginM: 15, targetMaxM: 300 };
const M_PER_DEG_LAT = 111_194.9;
const T0 = Date.UTC(2026, 9, 26, 0, 0, 0);
const SEC = 60;
// 1 秒ごと n 点。fn(i) → 安全艇から北へ何 m か(安全艇は原点固定)。
const boat = (fn, n = SEC, t0 = T0) => Array.from({ length: n }, (_, i) => ({ t: t0 + i * 1000, lat: 35.0 + fn(i) / M_PER_DEG_LAT, lon: 139.0 }));
const safety = boat(() => 0);
const run = (sailing, over = {}) => detectTarget({
  clipStartMs: T0, clipEndMs: T0 + (SEC - 1) * 1000, safetyPoints: safety, sailing, cfg: CFG, ...over,
});

test('clear target: boat A 20 m, others 120 m -> A, high', () => {
  const r = run([
    { sessionId: 'A', points: boat(() => 20) },
    { sessionId: 'B', points: boat(() => 120) },
    { sessionId: 'C', points: boat(() => 120) },
  ]);
  assert.deepEqual(r, { targetSessionId: 'A', confidence: 'high', alsoInShot: [] });
});

test('single boat close enough -> high', () => {
  assert.equal(run([{ sessionId: 'A', points: boat(() => 50) }]).confidence, 'high');
});

test('side by side: A 20 m, B 25 m -> A, low, alsoInShot [B]', () => {
  const r = run([{ sessionId: 'B', points: boat(() => 25) }, { sessionId: 'A', points: boat(() => 20) }]);
  assert.deepEqual(r, { targetSessionId: 'A', confidence: 'low', alsoInShot: ['B'] });
});

test('switch mid-clip: A near for 70% then B -> A', () => {
  const cut = 42; // 60 秒の 70%
  const r = run([
    { sessionId: 'A', points: boat((i) => (i < cut ? 20 : 200)) },
    { sessionId: 'B', points: boat((i) => (i < cut ? 200 : 20)) },
  ]);
  assert.equal(r.targetSessionId, 'A');
});

test('no safety track -> none', () => {
  const r = run([{ sessionId: 'A', points: boat(() => 20) }], { safetyPoints: [] });
  assert.deepEqual(r, { targetSessionId: null, confidence: 'none', alsoInShot: [] });
});

test('nearest 350 m -> none', () => {
  const r = run([{ sessionId: 'A', points: boat(() => 350) }]);
  assert.equal(r.confidence, 'none');
  assert.equal(r.targetSessionId, null);
});

test('boat with 5 overlapping seconds is ignored', () => {
  const r = run([
    { sessionId: 'short', points: boat(() => 5, 5) }, // 5 秒だけ重なる・とても近い
    { sessionId: 'A', points: boat(() => 100) },
  ]);
  assert.deepEqual(r, { targetSessionId: 'A', confidence: 'high', alsoInShot: [] });
});

test('only boat has fewer than 10 scored seconds -> none', () => {
  assert.equal(run([{ sessionId: 'short', points: boat(() => 5, 9) }]).confidence, 'none');
});

test('pickSafetySession prefers uploader, else largest overlap', () => {
  const s = [
    { id: 's1', ownerUserId: 'u1', startedMs: 0, endedMs: 1000 },
    { id: 's2', ownerUserId: 'u2', startedMs: 0, endedMs: 5000 },
    { id: 's3', ownerUserId: 'u3', startedMs: 3000, endedMs: 9000 },
  ];
  // 撮影者の記録が動画を覆うならそれ。
  assert.equal(pickSafetySession({ clipStartMs: 500, clipEndMs: 800, uploaderUserId: 'u1', safetySessions: s }), 's1');
  assert.equal(pickSafetySession({ clipStartMs: 500, clipEndMs: 800, uploaderUserId: 'u3', safetySessions: s }), 's1'); // u3 は覆っていない → 重なり最大(s1・s2 が同じなら先頭)
  assert.equal(pickSafetySession({ clipStartMs: 4000, clipEndMs: 8000, uploaderUserId: 'u9', safetySessions: s }), 's3');
  assert.equal(pickSafetySession({ clipStartMs: 20_000, clipEndMs: 21_000, uploaderUserId: 'u1', safetySessions: s }), null);
  assert.equal(pickSafetySession({ clipStartMs: 0, clipEndMs: 1, uploaderUserId: 'u1', safetySessions: [] }), null);
});

test('service: retargetDay writes target + filmedFromSessionId, skips manual', async () => {
  const { createVideoTargetService } = await import('../server/videoTargetService.js');
  const pts = { S: safety, A: boat(() => 20), B: boat(() => 120) };
  const rows = [
    { id: 'S', role: 'safety', owner_user_id: 'u1', started_ms: T0, ended_ms: T0 + 59_000 },
    { id: 'A', role: 'sailing', owner_user_id: 'u2', started_ms: T0, ended_ms: T0 + 59_000 },
    { id: 'B', role: 'sailing', owner_user_id: 'u3', started_ms: T0, ended_ms: T0 + 59_000 },
  ];
  const vs = new Map([
    ['v1', { id: 'v1', orgId: 'o', practiceDate: 'd', uploaderUserId: 'u1', recordedAt: T0, offsetMs: 0, durationS: 59, status: 'ready', targetSource: 'auto' }],
    ['v2', { id: 'v2', orgId: 'o', practiceDate: 'd', uploaderUserId: 'u1', recordedAt: T0, offsetMs: 0, durationS: 59, status: 'ready', targetSource: 'manual' }],
  ]);
  const videos = {
    get: (id) => vs.get(id),
    listByDay: () => [...vs.values()],
    setTarget: (id, x) => { Object.assign(vs.get(id), x, { targetSource: x.source }); return vs.get(id); },
  };
  const svc = createVideoTargetService({ videos, sessions: { listByOrgDate: () => rows, track: (id) => ({ points: pts[id] }) }, cfg: CFG });
  svc.retargetDay('o', 'd');
  assert.deepEqual([vs.get('v1').targetSessionId, vs.get('v1').confidence, vs.get('v1').filmedFromSessionId], ['A', 'high', 'S']);
  assert.equal(vs.get('v2').targetSessionId, undefined);
  svc.retargetVideo('v2');
  assert.equal(vs.get('v2').targetSessionId, undefined);
});

test('service: retargetDay reads each session track once per call', async () => {
  const { createVideoTargetService } = await import('../server/videoTargetService.js');
  const pts = { S: safety, A: boat(() => 20), B: boat(() => 120) };
  const rows = [
    { id: 'S', role: 'safety', owner_user_id: 'u1', started_ms: T0, ended_ms: T0 + 59_000 },
    { id: 'A', role: 'sailing', owner_user_id: 'u2', started_ms: T0, ended_ms: T0 + 59_000 },
    { id: 'B', role: 'sailing', owner_user_id: 'u3', started_ms: T0, ended_ms: T0 + 59_000 },
  ];
  const mkv = (id) => ({ id, orgId: 'o', practiceDate: 'd', uploaderUserId: 'u1', recordedAt: T0, offsetMs: 0, durationS: 59, status: 'ready', targetSource: 'auto' });
  const vs = new Map(['v1', 'v2', 'v3'].map((id) => [id, mkv(id)]));
  const videos = {
    get: (id) => vs.get(id),
    listByDay: () => [...vs.values()],
    setTarget: (id, x) => { Object.assign(vs.get(id), x, { targetSource: x.source }); return vs.get(id); },
  };
  const reads = [];
  const sessions = { listByOrgDate: () => rows, track: (id) => { reads.push(id); return { points: pts[id] }; } };
  const svc = createVideoTargetService({ videos, sessions, cfg: CFG });
  svc.retargetDay('o', 'd');
  assert.deepEqual([...reads].sort(), ['A', 'B', 'S']);
  assert.equal(vs.get('v3').targetSessionId, 'A');
  // 次の呼び出しは読み直す(記録が増えても古い軌跡を使わない)。
  reads.length = 0;
  svc.retargetDay('o', 'd');
  assert.deepEqual([...reads].sort(), ['A', 'B', 'S']);
});

test('pickSafetySession: 本人の覆う記録 > 今の記録(窓を覆うとき) > 重なり最大', () => {
  const A = { id: 'A', ownerUserId: 'x', startedMs: 0, endedMs: 1000 };
  const B = { id: 'B', ownerUserId: 'me', startedMs: 0, endedMs: 1000 };
  const pick = (over) => pickSafetySession({ clipStartMs: 100, clipEndMs: 200, uploaderUserId: 'me', safetySessions: [A, B], ...over });
  assert.equal(pick({ currentSessionId: 'A' }), 'B', '先に別の伴走艇が届いていても本人の記録に直る');
  assert.equal(pick({ currentSessionId: 'B', uploaderUserId: 'deleted-v1' }), 'B', '投稿者が外れても変えない');
  const C = { id: 'C', ownerUserId: 'y', startedMs: 2000, endedMs: 3000 };
  assert.equal(pick({ currentSessionId: 'A', uploaderUserId: 'z', safetySessions: [A, C], clipStartMs: 2100, clipEndMs: 2200 }), 'C', 'ずれの修正で別の記録に移ったら選び直す');
});

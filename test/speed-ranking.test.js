// test/speed-ranking.test.js — 練習日の最高速ランキング(S6.6)。合成データのみ(原点 lat 35.0 lon 139.0)。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankDay } from '../server/domain/speedRanking.js';
import { startApi, skip, T0 } from './helpers/apiHarness.js';

const KN = 1852 / 3600; // m/s per kn
const M_PER_DEG_LON = (111194.9266 * Math.cos(35 * Math.PI / 180));
// 東へ進む 1 秒刻みの点列。speedsKn[i] は i 秒目から i+1 秒目の速度。
const track = (speedsKn, t0 = T0) => {
  const pts = [{ t: t0, lat: 35.0, lon: 139.0 }];
  let x = 0;
  speedsKn.forEach((kn, i) => {
    x += kn * KN;
    pts.push({ t: t0 + (i + 1) * 1000, lat: 35.0, lon: 139.0 + x / M_PER_DEG_LON });
  });
  return pts;
};
const near = (a, b, eps = 0.05) => assert.ok(Math.abs(a - b) < eps, `${a} !~ ${b}`);

test('steady track reports its speed with window bounds', () => {
  const [r] = rankDay([{ sessionId: 's1', boatNo: '1', points: track(Array(30).fill(6)) }]);
  near(r.topSpeedKn, 6);
  assert.equal(r.topEndMs - r.topAtMs, 10_000);
  near(r.avgSailingKn, 6);
  near(r.distanceM, 6 * KN * 30, 1);
});

test('single 2 s spike of 40 kn does not win over steady 6 kn', () => {
  // 1 艇は 2 kn 巡航中に 2 秒だけ 40 kn。10 秒平均は (2×40+8×2)/10 = 9.6 kn に収まる。もう 1 艇は 12 kn で一定。
  const spike = Array(30).fill(2); spike[14] = 40; spike[15] = 40;
  const rows = rankDay([
    { sessionId: 'spike', boatNo: 'A', points: track(spike) },
    { sessionId: 'steady', boatNo: 'B', points: track(Array(30).fill(12)) },
  ]);
  assert.equal(rows[0].sessionId, 'steady');
  near(rows[1].topSpeedKn, 9.6);
  // 一定 6 kn の艇に対しても、2 秒のスパイクは 40 kn とは出ない(平均で頭打ち)。
  const [one] = rankDay([{ sessionId: 'spike', boatNo: 'A', points: track(spike) }]);
  assert.ok(one.topSpeedKn < 12);
  assert.ok(one.topAtMs <= T0 + 14_000 && one.topEndMs >= T0 + 16_000, 'window covers the spike');
});

test('segments under 1 kn excluded from average', () => {
  // 10 秒止まって(0.5 kn)、20 秒 6 kn。
  const [r] = rankDay([{ sessionId: 's', boatNo: '1', points: track([...Array(10).fill(0.5), ...Array(20).fill(6)]) }]);
  near(r.avgSailingKn, 6);
  near(r.distanceM, 6 * KN * 20, 1);
});

test('rows sorted desc and short or empty tracks are safe', () => {
  const rows = rankDay([
    { sessionId: 'slow', boatNo: '1', points: track(Array(20).fill(4)) },
    { sessionId: 'fast', boatNo: '2', points: track(Array(20).fill(9)) },
    { sessionId: 'empty', boatNo: '3', points: [] },
    { sessionId: 'short', boatNo: '4', points: track([6, 6, 6]) },
  ]);
  assert.deepEqual(rows.map((r) => r.sessionId), ['fast', 'short', 'slow', 'empty']);
  assert.equal(rows[3].topSpeedKn, 0);
  assert.equal(rows[3].topAtMs, null);
  near(rows[1].topSpeedKn, 6);
});

const setTrack = (t, id, points) => t.db.prepare('UPDATE tracks SET points = ? WHERE session_id = ?').run(JSON.stringify(points), id);

test('safety session not in ranking API; hidden sessions and non-members handled', { skip }, async () => {
  const t = await startApi();
  try {
    const a = t.mkUser(); const b = t.mkUser(); const outsider = t.mkUser();
    const org = t.mkOrg(a, b);
    const hd = { 'x-sailviz-org': org.id };
    const url = `/api/orgs/${org.id}/practice/2026-10-26/ranking`;
    const slow = await t.recordFull(a, { visibility: 'org', boatNo: '1111' }, hd);
    const fast = await t.recordFull(b, { visibility: 'org', boatNo: '2222' }, hd);
    const hidden = await t.recordFull(a, { visibility: 'private', boatNo: '3333' }, hd);
    const safety = await t.recordFull(b, { role: 'safety', boatNo: '', crew: [] }, hd);
    setTrack(t, slow.s.id, track(Array(30).fill(5)));
    setTrack(t, fast.s.id, track(Array(30).fill(11)));
    setTrack(t, hidden.s.id, track(Array(30).fill(20)));
    setTrack(t, safety.s.id, track(Array(30).fill(30)));
    const r = await t.call('GET', url, b.tok, undefined, hd);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual(body.map((x) => x.sessionId), [fast.s.id, slow.s.id]);
    assert.deepEqual(Object.keys(body[0]).sort(), ['avgSailingKn', 'boatNo', 'distanceM', 'sessionId', 'topAtMs', 'topEndMs', 'topSpeedKn']);
    assert.equal(body[0].boatNo, '2222');
    near(body[0].topSpeedKn, 11);
    console.log('SAMPLE ranking', JSON.stringify(body));
    // 本人には非公開の艇も入る。
    assert.equal((await (await t.call('GET', url, a.tok, undefined, hd)).json()).length, 3);
    assert.equal((await t.call('GET', url, outsider.tok, undefined, hd)).status, 404);
    assert.equal((await t.call('GET', url)).status, 401);
    assert.equal((await t.call('GET', `/api/orgs/${org.id}/practice/bad/ranking`, a.tok, undefined, hd)).status, 422);
  } finally { await t.close(); }
});

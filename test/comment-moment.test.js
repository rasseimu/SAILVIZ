// test/comment-moment.test.js — コメントを書いた時点の走り(クローズ・リーチング・ランニング)とレースの判定。
// sailAt(純関数)と createCommentMomentService(失敗しても例外を投げない)。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sailAt } from '../server/domain/commentMoment.js';
import { createCommentMomentService } from '../server/commentMomentService.js';

const DEG = 1 / 111195; // 緯度 1m 相当

// test/sailbands.test.js と同じ合成航跡: legs [{sec, hdg, turn?}] を 1Hz で走る(t は t0 秒から)。
// 通常は 3 m/s。turn: true のレグは始めと終わりの 4 秒を 1 m/s にする(切り返しの失速)。
function run(legs, t0 = 0) {
  const points = [];
  let lat = 0, lon = 0, t = t0;
  for (const leg of legs) {
    for (let j = 0; j < leg.sec; j++) {
      const speed = leg.turn && (j < 4 || j >= leg.sec - 4) ? 1 : 3;
      const r = leg.hdg * Math.PI / 180;
      lat += speed * Math.cos(r) * DEG; lon += speed * Math.sin(r) * DEG;
      points.push({ t: t * 1000, lat, lon, speed }); t++;
    }
  }
  return points;
}
// 手動の北風を付けた艇(deg = null なら手動の風軸なし = タックから推定)
const boat = (points, deg = 0, extra = {}) => ({
  track: { points, ...(deg == null ? {} : { windAxisOverrides: [{ start: points[0].t, end: points.at(-1).t, manualDeg: deg }] }) }, ...extra,
});
const UP = [{ sec: 200, hdg: 45 }];
const DOWN = [{ sec: 200, hdg: 160 }];
const REACH = [{ sec: 200, hdg: 90 }];
const BEAT = Array.from({ length: 6 }, (_, i) => ({ sec: 40, hdg: i % 2 ? 315 : 45, turn: true }));

test('sailAt: 上りは upwind、横風は reach、下りは downwind', () => {
  assert.equal(sailAt({ boats: [boat(run(UP))], atMs: 100_000 }), 'upwind');
  assert.equal(sailAt({ boats: [boat(run(REACH))], atMs: 100_000 }), 'reach');
  assert.equal(sailAt({ boats: [boat(run(DOWN))], atMs: 100_000 }), 'downwind');
});

test('sailAt: 上り→下りの航跡は、その時刻の帯の走り。短い切れ目(回航)はまたぐ', () => {
  const b = boat(run([{ sec: 150, hdg: 45 }, { sec: 4, hdg: 100 }, { sec: 150, hdg: 160 }]));
  assert.equal(sailAt({ boats: [b], atMs: 80_000 }), 'upwind');
  assert.equal(sailAt({ boats: [b], atMs: 230_000 }), 'downwind');
});

test('sailAt: 風向はタックから推定する。艇のマークと除外を使う。タックも手動の風軸も無ければ null', () => {
  const points = run([...BEAT, { sec: 80, hdg: 90 }]);
  assert.equal(sailAt({ boats: [boat(points, null)], atMs: 100_000 }), 'upwind');
  assert.equal(sailAt({ boats: [boat(points, null)], atMs: 280_000 }), 'reach');
  const marks = [40, 80, 120, 160, 200].map((i) => ({ lat: points[i].lat, lon: points[i].lon }));
  assert.equal(sailAt({ boats: [boat(points, null, { marks })], atMs: 100_000 }), null);
  const excluded = { track: { points, maneuverExclusions: [{ start: 0, end: 320_000 }] } };
  assert.equal(sailAt({ boats: [excluded], atMs: 100_000 }), null);
  assert.equal(sailAt({ boats: [boat(run(UP), null)], atMs: 100_000 }), null);
  const still = Array.from({ length: 200 }, (_, i) => ({ t: i * 1000, lat: 0, lon: 0 }));
  assert.equal(sailAt({ boats: [boat(still)], atMs: 100_000 }), null);
});

test('sailAt: 航跡の外の時刻は null。外の艇は多数決に数えない', () => {
  const b = boat(run(UP));
  assert.equal(sailAt({ boats: [b], atMs: -1000 }), null);
  assert.equal(sailAt({ boats: [b], atMs: 200_000 }), null); // 最後の点は 199 秒
  // 端の 3 秒は前後の進路が取れないので、Web の帯と同じく帯の外(最後の点の近くでは 196 秒まで)
  assert.equal(sailAt({ boats: [b], atMs: 196_000 }), 'upwind');
  assert.equal(sailAt({ boats: [b], atMs: 199_000 }), null);
  // 下りの 2 艇は、atMs の 20 秒前に終わる(前後 60 秒の窓には重なるが、数えない)
  const early = () => boat(run([{ sec: 81, hdg: 160 }]));
  assert.equal(sailAt({ boats: [b, early(), early()], atMs: 100_000 }), 'upwind');
});

test('sailAt: 艇でいちばん多い走り。最多が同数は null', () => {
  const up = () => boat(run(UP));
  const reach = () => boat(run(REACH));
  const down = () => boat(run(DOWN));
  assert.equal(sailAt({ boats: [up(), up(), down()], atMs: 100_000 }), 'upwind');
  assert.equal(sailAt({ boats: [reach(), reach(), up(), down()], atMs: 100_000 }), 'reach');
  assert.equal(sailAt({ boats: [up(), down()], atMs: 100_000 }), null);
  assert.equal(sailAt({ boats: [up(), reach(), down()], atMs: 100_000 }), null);
});

test('sailAt: 艇なし・点なし・時刻なしは null', () => {
  assert.equal(sailAt({ boats: [], atMs: 1 }), null);
  assert.equal(sailAt({ boats: [{ track: null }, { track: { points: [] } }], atMs: 1 }), null);
  assert.equal(sailAt({ boats: [boat(run(UP))], atMs: null }), null);
});

// ---- サービス(DB を使わない偽の repo) ----

const row = (id, over = {}) => ({ id, status: 'finalized', role: 'sailing', practice_day_id: 'pd1', ...over });
function fakes({ rows = [row('s1')], raceIds = ['rc1'], marksOf = () => ({ rev: 1, marks: [] }), visibility = () => 'public' } = {}) {
  const calls = { marks: 0 };
  const deps = {
    sessions: { track: () => boat(run(UP)).track, marksOf: (id) => { calls.marks += 1; return marksOf(id); } },
    videos: { get: () => null },
    races: { raceIdsAt: () => raceIds, get: (id) => ({ id, visibility: visibility(id), orgId: 'o1' }) },
    access: {
      day: () => ({ day: { id: 'pd1' }, sessions: rows }),
      session: () => ({ session: rows[0], day: { id: 'pd1' } }),
      partsOfDay: () => ({ sessions: rows.map((r) => ({ row: r })) }),
    },
    log: (m) => (calls.log = m),
  };
  return { service: createCommentMomentService(deps), calls };
}
const day = { targetType: 'day', targetId: 'pd1' };
const me = { kind: 'user', userId: 'u1', orgIds: [] };

test('resolve: 時刻・走り・レースを返す', () => {
  const { service, calls } = fakes();
  assert.deepEqual(service.resolve(me, { ...day, atMs: 100_000 }), { atMs: 100_000, sail: 'upwind', raceId: 'rc1' });
  assert.equal(calls.marks, 1); // マークは練習日ごとに 1 回
});

test('resolve: 時刻が無ければ走りもレースも調べない', () => {
  const { service, calls } = fakes();
  assert.deepEqual(service.resolve(me, day), { atMs: null, sail: null, raceId: null });
  assert.equal(calls.marks, 0);
});

test('resolve: どの艇の航跡の外でも判定しない', () => {
  const { service, calls } = fakes();
  assert.equal(service.resolve(me, { ...day, atMs: 9_000_000 }).sail, null);
  assert.equal(calls.marks, 0);
});

test('resolve: 安全艇は多数決に入れない。レースが 2 つなら付けない', () => {
  const { service } = fakes({ rows: [row('s1', { role: 'safety' })], raceIds: ['rc1', 'rc2'] });
  assert.deepEqual(service.resolve(me, { ...day, atMs: 100_000 }), { atMs: 100_000, sail: null, raceId: null });
});

test('resolve: レースは書いた人が読めるものだけを数える', () => {
  const at = { ...day, atMs: 100_000 };
  const one = fakes({ raceIds: ['rc1', 'rc2'], visibility: (id) => (id === 'rc1' ? 'org' : 'public') });
  assert.equal(one.service.resolve(me, at).raceId, 'rc2'); // rc1 はほかの組織の限定レース
  assert.equal(one.service.resolve({ ...me, orgIds: ['o1'] }, at).raceId, null); // 両方読める
  assert.equal(fakes({ visibility: () => 'org' }).service.resolve(me, at).raceId, null);
});

test('resolve: 走りの判定が失敗しても例外を投げず、時刻とレースは残る。ログに例外の本文を出さない', () => {
  const { service, calls } = fakes({ marksOf: () => { throw new Error('secret detail'); } });
  assert.deepEqual(service.resolve(me, { ...day, atMs: 100_000 }), { atMs: 100_000, sail: null, raceId: 'rc1' });
  assert.ok(calls.log && !calls.log.includes('secret'), calls.log);
});

test('resolve: 読み出しが失敗しても例外を投げない', () => {
  const service = createCommentMomentService({
    sessions: {}, videos: { get: () => { throw new Error('x'); } }, races: null, access: { day: () => { throw new Error('x'); } }, log: () => {},
  });
  assert.deepEqual(service.resolve(me, { ...day, atMs: 5 }), { atMs: 5, sail: null, raceId: null });
  assert.deepEqual(service.resolve(me, { targetType: 'video', targetId: 'v', positionMs: 0 }), { atMs: null, sail: null, raceId: null });
});

// test/race-lines.test.js — スタートラインとゴールラインの自動配置(server/domain/raceLines.js)。合成データのみ(座標は架空)。
// 座標は、原点(北緯35・東経139)から東へ x m・北へ y m で作る。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoRaceLines } from '../server/domain/raceLines.js';

const M = 111_194.93; // 緯度 1 度 = 約 111.195 km
const LAT0 = 35; const LON0 = 139;
const KX = M * Math.cos((LAT0 * Math.PI) / 180);
const ll = (x, y) => ({ lat: LAT0 + y / M, lon: LON0 + x / KX });
const xy = ([lat, lon]) => [(lon - LON0) * KX, (lat - LAT0) * M];
const near = (a, b, tol = 1.5) => assert.ok(Math.abs(a - b) <= tol, `${a} ≈ ${b}`);
const nearPt = (line, i, x, y, tol) => { const p = xy(line[i]); near(p[0], x, tol); near(p[1], y, tol); };
const T0 = 1_000_000_000_000;

// 時刻 t0 から 1 秒おきに、(x0,y0) から速さ (vx,vy) m/s でまっすぐ進む点列。
const straight = (from, to, x0, y0, vx, vy) => {
  const out = [];
  for (let s = from; s <= to; s++) out.push({ t: T0 + s * 1000, ...ll(x0 + vx * s, y0 + vy * s) });
  return out;
};
const at = (s) => T0 + s * 1000;

test('スタートライン: 風上に一番いる艇の 2 m 風上に、風向と直角。中心は横の広がりの真ん中、片側は 25 m 以上', () => {
  // 風は北から。スタート(s=0)に x=-30,-10,10,30、y=0,-2,1,-1。
  const tracks = [[-30, 0], [-10, -2], [10, 1], [30, -1]].map(([x, y]) => straight(-60, 60, x, y, 0, 1));
  const { startLine } = autoRaceLines({ tracks, windDeg: 0, startsAt: at(0), goalAt: at(600) });
  nearPt(startLine, 0, -40, 3); nearPt(startLine, 1, 40, 3); // 片側 = max(25, 60/2+10)=40
  const narrow = [[-5, 0], [5, 1]].map(([x, y]) => straight(-60, 60, x, y, 0, 1));
  const l = autoRaceLines({ tracks: narrow, windDeg: 0, startsAt: at(0), goalAt: at(600) }).startLine;
  nearPt(l, 0, -25, 3); nearPt(l, 1, 25, 3);
});

test('スタートライン: 1 艇だけ 12 m を超えて飛び出していたら、次の艇に合わせる', () => {
  const tracks = [[-30, 30], [-10, 0], [10, 1], [30, -1]].map(([x, y]) => straight(-60, 60, x, y, 0, 1));
  const { startLine } = autoRaceLines({ tracks, windDeg: 0, startsAt: at(0), goalAt: at(600) });
  near(xy(startLine[0])[1], 3, 1); near(xy(startLine[1])[1], 3, 1);
});

test('スタートライン: 風向が変わると線の向きも変わる(風が東からなら南北の線)', () => {
  const tracks = [[0, -20], [1, 20]].map(([x, y]) => straight(-60, 60, x, y, 1, 0));
  const { startLine } = autoRaceLines({ tracks, windDeg: 90, startsAt: at(0), goalAt: at(600) });
  near(xy(startLine[0])[0], 3, 1); near(xy(startLine[1])[0], 3, 1);
  near(Math.abs(xy(startLine[0])[1] - xy(startLine[1])[1]), 60, 2); // 片側 30
});

test('ゴールライン(1 着ゴールあり): 一番多くの艇が通る艇の位置に、その艇の進行方向と直角。長さは通った場所に 12 m ずつ足す', () => {
  // 3 艇とも北へ 2 m/s。1 着ゴール(s=100)のとき、先頭は (0,200)、ほかは (20,180)・(-15,160)。
  const tracks = [straight(0, 200, 0, 0, 0, 2), straight(0, 200, 20, -20, 0, 2), straight(0, 200, -15, -40, 0, 2)];
  const r = autoRaceLines({ tracks, windDeg: 0, startsAt: at(0), firstFinishAt: at(100), goalAt: at(160) });
  nearPt(r.finishLine, 0, -27, 200); nearPt(r.finishLine, 1, 32, 200);
});

test('ゴールライン(1 着ゴールあり): 前にいても誰も通らない艇(はぐれた艇)は選ばない。止まっている艇の向きは使わない', () => {
  const fleet = [straight(0, 200, 0, 0, 0, 2), straight(0, 200, 20, -20, 0, 2), straight(0, 200, -15, -40, 0, 2)];
  const stray = straight(0, 200, 400, 150, 0, 2); // ずっと前を走るが、誰も通らない
  const parked = straight(0, 200, 0, 900, 0, 0); // 前で止まっている(向きが無い)
  const r = autoRaceLines({ tracks: [...fleet, stray, parked], windDeg: 0, startsAt: at(0), firstFinishAt: at(100), goalAt: at(160) });
  near(xy(r.finishLine[0])[1], 200, 1); near(xy(r.finishLine[1])[1], 200, 1);
});

test('ゴールライン(1 着ゴールあり): 先頭艇の進行方向と必ず直角で、風向とは無関係', () => {
  const tracks = [straight(0, 200, 0, 0, 1.5, 1.5), straight(0, 200, 10, -20, 1.5, 1.5)];
  const a = autoRaceLines({ tracks, windDeg: 0, startsAt: at(0), firstFinishAt: at(100), goalAt: at(160) }).finishLine;
  const b = autoRaceLines({ tracks, windDeg: 135, startsAt: at(0), firstFinishAt: at(100), goalAt: at(160) }).finishLine;
  assert.deepEqual(a, b);
  const [p, q] = a.map(xy);
  const dot = (q[0] - p[0]) * 1 + (q[1] - p[1]) * 1; // 進行方向 (1,1) との内積
  near(dot / Math.hypot(q[0] - p[0], q[1] - p[1]), 0, 0.02);
  // 風向が分からなくても、ゴールラインは引ける(スタートラインは引けない)
  const c = autoRaceLines({ tracks, windDeg: null, startsAt: at(0), firstFinishAt: at(100), goalAt: at(160) });
  assert.deepEqual(c.finishLine, a);
  assert.equal(c.startLine, null);
});

test('ゴールライン(1 着ゴール無し): 終了のころに全艇が通った場所に、風向と直角。片側は max(25, 広がり/2+12)', () => {
  // goalAt = s=600。3 艇が、最後の 3 割(s=420〜600)のうちに y=0 を北へ通る(x = -10, 0, 10)。通ったあと 100 m ほど進む。
  const boat = (x, cross) => straight(0, 600, x, -cross * 1, 0, 1);
  const tracks = [boat(-10, 480), boat(0, 500), boat(10, 520)];
  const r = autoRaceLines({ tracks, windDeg: 0, startsAt: at(0), goalAt: at(600) });
  const [p, q] = r.finishLine.map(xy);
  near(p[1], q[1], 0.5);
  near(p[0], -25, 6); near(q[0], 25, 6);
});

test('出せないときは null: 艇が無い・時刻の前後 30 秒に点が無い・風向が無い', () => {
  assert.deepEqual(autoRaceLines({ tracks: [], windDeg: 0, startsAt: at(0), goalAt: at(600) }), { startLine: null, finishLine: null });
  const gap = [straight(100, 200, 0, 0, 0, 1)]; // 0 秒の 30 秒前後に点が無い
  assert.equal(autoRaceLines({ tracks: gap, windDeg: 0, startsAt: at(0), goalAt: at(600) }).startLine, null);
  const one = [straight(-60, 700, 0, 0, 0, 1)];
  const r = autoRaceLines({ tracks: one, windDeg: null, startsAt: at(0), goalAt: at(600) });
  assert.deepEqual(r, { startLine: null, finishLine: null });
  // 前後の片方だけが 30 秒より離れている艇は使わない
  const holed = [[...straight(-60, -31, 0, 0, 0, 1), ...straight(1, 60, 0, 0, 0, 1)]];
  assert.equal(autoRaceLines({ tracks: holed, windDeg: 0, startsAt: at(0), goalAt: at(600) }).startLine, null);
});

test('12 時間・1 秒おきの点でも 1 レースあたり 1 秒かからない', () => {
  const tracks = Array.from({ length: 12 }, (_, i) => straight(0, 12 * 3600, i * 12, 0, 0, 1));
  const t = performance.now();
  autoRaceLines({ tracks, windDeg: 0, startsAt: at(100), firstFinishAt: at(200), goalAt: at(12 * 3600) });
  autoRaceLines({ tracks, windDeg: 0, startsAt: at(100), goalAt: at(12 * 3600) });
  assert.ok(performance.now() - t < 2000, `2 レース分で ${Math.round(performance.now() - t)} ms`);
});

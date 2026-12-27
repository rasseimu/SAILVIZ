// test/sailbands.test.js
// クローズ/リーチング/ランニングの帯(座標はダミー)。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BAND_KINDS, SAIL_BAND_FILL, bandWindOf, pointOfSailAt, pointOfSailBands } from '../src/sailbands.js';
import { estimateWindAxisSeries, windDirAt, circDiffDeg } from '../src/windaxis.js';
import { createTimeline } from '../src/timeline.js';

const DEG = 1 / 111195; // 緯度 1m 相当
const NORTH = () => 0; // 北風

// legs: [{sec, hdg, turn?}] を 1Hz で順に走る(t は t0 秒から)。通常は 3 m/s。
// turn: true のレグは始めと終わりの 4 秒を 1 m/s にする(切り返しの失速。減速の大きい旋回はタックと判別される)。
function run(legs, t0 = 0) {
  const points = [];
  let lat = 35, lon = 139, t = t0;
  for (const leg of legs) {
    for (let j = 0; j < leg.sec; j++) {
      const speed = leg.turn && (j < 4 || j >= leg.sec - 4) ? 1 : 3;
      const r = leg.hdg * Math.PI / 180;
      lat += speed * Math.cos(r) * DEG; lon += speed * Math.sin(r) * DEG / Math.cos(35 * Math.PI / 180);
      points.push({ t: t * 1000, lat, lon, speed }); t++;
    }
  }
  return points;
}
// 風向 wind の中の上り(左右に ±45°)を n レグ。レグの境目がタックになる(n - 1 本)。
const beat = (n, wind = 0) => Array.from({ length: n }, (_, i) => ({ sec: 40, hdg: (wind + (i % 2 ? 315 : 45)) % 360, turn: true }));
const manual = (points, deg = 0) => [{ start: points[0].t, end: points.at(-1).t, manualDeg: deg }];
const track = (points, extra = {}) => ({ visible: true, points, tRange: { start: points[0].t, end: points.at(-1).t }, ...extra });
// 手動の北風を付けた艇(帯の形だけを見るテスト用)
const boat = (points, extra = {}) => track(points, { windAxisOverrides: manual(points), ...extra });
const kindAt = (tr, sec, opts) => pointOfSailAt(tr.points, bandWindOf(tr, opts), sec * 1000);
const kinds = (tracks, range) => pointOfSailBands(tracks, { range }).map((b) => b.kind);

test('pointOfSailAt: 風向との角度が 60 度未満はクローズ、130 度超はランニング、間はリーチング。止まっている・風向なしは null', () => {
  const at = (hdg) => pointOfSailAt(run([{ sec: 30, hdg }]), NORTH, 15000);
  assert.deepEqual([0, 45, 55].map(at), ['upwind', 'upwind', 'upwind']);
  assert.deepEqual([65, 90, 125, 235, 270, 295].map(at), ['reach', 'reach', 'reach', 'reach', 'reach', 'reach']);
  assert.deepEqual([135, 150, 180, 225].map(at), ['downwind', 'downwind', 'downwind', 'downwind']);
  const still = Array.from({ length: 30 }, (_, i) => ({ t: i * 1000, lat: 0, lon: 0 }));
  assert.equal(pointOfSailAt(still, NORTH, 15000), null);
  assert.equal(pointOfSailAt(run([{ sec: 30, hdg: 45 }]), () => null, 15000), null);
});

test('風向はその艇のタックから推定する。タックの後のリーチは 70・90・110 度のどれもリーチング', () => {
  for (const hdg of [70, 90, 110, 250, 270, 290]) {
    const tr = track(run([...beat(6), { sec: 80, hdg }]));
    assert.equal(kindAt(tr, 100), 'upwind', `beat ${hdg}`);
    assert.equal(kindAt(tr, 280), 'reach', `reach ${hdg}`);
  }
});

test('風下の非対称なジャイブの後のリーチは、地図の風軸(30 度ずれる)に引きずられずリーチング', () => {
  // 風下は 100°と 200°のジャイブ(二等分 150° → 風向 330° と読める非対称)。そのあと風上へ回航せずに 105° のリーチ。
  // 長い風下(10 分)の後は、地図の風軸がジャイブだけから決まる。
  const gybes = Array.from({ length: 10 }, (_, i) => ({ sec: 60, hdg: i % 2 ? 200 : 100 }));
  const tr = track(run([...beat(6), ...gybes, { sec: 90, hdg: 105 }]));
  const old = windDirAt(estimateWindAxisSeries(tr), 885_000);
  assert.ok(Math.abs(circDiffDeg(old, 0)) >= 20, `地図の風軸は ${old}`);
  assert.equal(kindAt(tr, 885), 'reach');
});

test('タックが 1 本も無い艇は風向が決まらず、帯なし', () => {
  const tr = track(run([{ sec: 60, hdg: 45 }, { sec: 60, hdg: 150 }, { sec: 60, hdg: 230 }]));
  assert.equal(bandWindOf(tr)(30_000), null);
  assert.deepEqual(kinds([tr], { start: 0, end: 179_000 }), []);
});

test('115 度を超える旋回(マーク回航など)は、減速が大きくても風向の推定に使わない', () => {
  const tr = track(run([{ sec: 60, hdg: 45, turn: true }, { sec: 60, hdg: 195, turn: true }]));
  assert.equal(bandWindOf(tr)(30_000), null);
});

test('手で直した風軸は、その時刻だけタックの推定より優先する', () => {
  const tr = track(run(beat(8)), { windAxisOverrides: [{ start: 100_000, end: 200_000, manualDeg: 180 }] });
  assert.equal(kindAt(tr, 60), 'upwind');
  assert.equal(kindAt(tr, 150), 'downwind');
  assert.equal(kindAt(tr, 260), 'upwind');
  // タックが無くても、手動の風軸があれば決まる
  assert.equal(kindAt(boat(run([{ sec: 60, hdg: 90 }])), 30), 'reach');
});

test('区間の風軸の再推定は、その区間の時刻ではその区間のタックだけを使う', () => {
  // 上り 8 レグ(風向 0°)のあと 2 レグ(風向 60°。タック 1 本)。再推定しないと、近い 5 本の多くは前の区間。
  const points = run([...beat(8), ...beat(2, 60), { sec: 60, hdg: 100 }]);
  assert.equal(kindAt(track(points), 440), 'reach'); // 100° を風向 0° で読む
  const tr = track(points, { windAxisOverrides: [{ start: 320_000, end: 459_000 }] });
  assert.equal(kindAt(tr, 440), 'upwind'); // 風向 60° なら 40°
});

test('除外したタックは風向の推定に使わない', () => {
  const points = run([...beat(6), ...beat(6, 60), { sec: 60, hdg: 100 }]);
  assert.equal(kindAt(track(points), 510), 'upwind'); // 近いタックは風向 60°
  const tr = track(points, { maneuverExclusions: [{ start: 250_000, end: 480_000 }] });
  assert.equal(kindAt(tr, 510), 'reach'); // 風向 0° のタックだけ
  assert.equal(bandWindOf(track(points, { maneuverExclusions: [{ start: 0, end: 540_000 }] }))(510_000), null);
});

test('マーク近くの旋回は使わない(地図の風軸と同じ)。艇ごとのマークがあればそれを使う', () => {
  const points = run(beat(4));
  const marks = [40, 80, 120].map((i) => ({ lat: points[i].lat, lon: points[i].lon }));
  assert.equal(bandWindOf(track(points), { marks })(60_000), null);
  assert.equal(bandWindOf(track(points, { marks }))(60_000), null);
  assert.deepEqual(pointOfSailBands([track(points)], { range: { start: 0, end: 159_000 }, marks }), []);
  assert.deepEqual(kinds([track(points)], { start: 0, end: 159_000 }), ['upwind']);
});

test('タックと判別された風下のジャイブで、風向が 180 度ひっくり返らない', () => {
  // 上り(タック 7 本)のあと、減速の大きいジャイブ 4 本(タックと判別される)。近い 5 本はジャイブが多い。
  const gybes = [135, 225, 135, 225, 135].map((hdg) => ({ sec: 40, hdg, turn: true }));
  const tr = track(run([...beat(8), ...gybes]));
  assert.ok(Math.abs(circDiffDeg(bandWindOf(tr)(500_000), 0)) < 10, String(bandWindOf(tr)(500_000)));
  assert.equal(kindAt(tr, 500), 'downwind');
});

test('pointOfSailBands: 上り→下りを2本の帯にし、短い切れ目(回航)はちらつかせない', () => {
  const tr = boat(run([{ sec: 120, hdg: 45 }, { sec: 4, hdg: 100 }, { sec: 120, hdg: 160 }]));
  const bands = pointOfSailBands([tr], { range: { start: 0, end: 243000 }, mode: 'absolute' });
  assert.deepEqual(bands.map((b) => b.kind), ['upwind', 'downwind']);
  assert.ok(bands[0].start <= 4000 && Math.abs(bands[0].end - 120000) <= 6000, JSON.stringify(bands[0]));
  assert.ok(Math.abs(bands[1].start - 124000) <= 6000 && bands[1].end >= 236000, JSON.stringify(bands[1]));
});

test('pointOfSailBands: 上り→リーチ→下りは 3 本の帯', () => {
  const tr = boat(run([{ sec: 100, hdg: 45 }, { sec: 100, hdg: 95 }, { sec: 100, hdg: 160 }]));
  assert.deepEqual(kinds([tr], { start: 0, end: 299_000 }), ['upwind', 'reach', 'downwind']);
});

test('pointOfSailBands: 艇の最多の走り。最多が同数なら帯なし。風向の無い艇・非表示の艇は数えない', () => {
  const up = () => boat(run([{ sec: 60, hdg: 45 }]));
  const reach = () => boat(run([{ sec: 60, hdg: 90 }]));
  const down = () => boat(run([{ sec: 60, hdg: 170 }]));
  const range = { start: 0, end: 59000 };
  assert.deepEqual(kinds([up(), up(), down()], range), ['upwind']);
  assert.deepEqual(kinds([reach(), reach(), up(), down()], range), ['reach']);
  assert.deepEqual(kinds([up(), down()], range), []);
  assert.deepEqual(kinds([up(), reach(), down()], range), []);
  assert.deepEqual(kinds([up(), up(), reach(), reach(), down()], range), []);
  assert.deepEqual(kinds([track(run([{ sec: 60, hdg: 45 }])), down()], range), ['downwind']);
  assert.deepEqual(kinds([up(), { ...down(), visible: false }], range), ['upwind']);
});

test('pointOfSailBands: elapsed は各艇自身の開始を0に。範囲が空・艇なしは []', () => {
  const late = boat(run([{ sec: 60, hdg: 45 }], 5000)); // 5000 秒後に開始
  const bands = pointOfSailBands([late], { range: { start: 0, end: 59000 }, mode: 'elapsed' });
  assert.deepEqual(bands.map((b) => b.kind), ['upwind']);
  assert.deepEqual(pointOfSailBands([late], { range: { start: 0, end: 59000 }, mode: 'absolute' }), []);
  assert.deepEqual(pointOfSailBands([], { range: { start: 0, end: 1 } }), []);
  assert.deepEqual(pointOfSailBands([late], { range: { start: 5, end: 5 } }), []);
});

test('帯の色は 3 種で別々。下バーと凡例は同じ色で、クローズ・リーチング・ランニングの順', () => {
  assert.deepEqual(BAND_KINDS, ['upwind', 'reach', 'downwind']);
  assert.deepEqual(Object.keys(SAIL_BAND_FILL), BAND_KINDS);
  assert.equal(new Set(Object.values(SAIL_BAND_FILL)).size, 3);

  const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  for (const k of BAND_KINDS) assert.ok(css.includes(`.sp-band-${k} { background: ${SAIL_BAND_FILL[k]};`), k);
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const legend = html.slice(html.indexOf('id="speed-panel-legend"'), html.indexOf('id="speed-panel-body"'));
  assert.match(legend, /sp-band-upwind[\s\S]*クローズ[\s\S]*sp-band-reach[\s\S]*リーチング[\s\S]*sp-band-downwind[\s\S]*ランニング（推定）/);

  const fills = [];
  const ctx = new Proxy({}, {
    get: (o, p) => (p in o ? o[p] : () => {}),
    set: (o, p, v) => { if (p === 'fillStyle') fills.push(v); o[p] = v; return true; },
  });
  const canvas = { width: 600, height: 48, getContext: () => ctx, addEventListener: () => {} };
  const range = { start: 0, end: 30_000 };
  createTimeline(canvas, {}).render({
    range, crop: range, now: 0, events: [],
    bands: BAND_KINDS.map((kind, i) => ({ kind, start: i * 10_000, end: (i + 1) * 10_000 })),
  });
  assert.deepEqual(fills.slice(0, 3), BAND_KINDS.map((k) => SAIL_BAND_FILL[k]));
});

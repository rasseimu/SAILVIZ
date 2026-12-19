// test/speed-ranking.test.js — 練習日の最高速ランキング(S6.6)。合成データのみ(原点 lat 35.0 lon 139.0)。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankDay, cropWindow, rankingRuns, rankingInput } from '../server/domain/speedRanking.js';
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

// --- Web の艇の切り取り範囲・除外区間(合成データのみ) ---
// 前後 20 秒は車での移動(40 kn)、間の 60 秒は 6 kn で帆走。
const withCar = (t0 = T0, sailKn = 6) => track([...Array(20).fill(40), ...Array(60).fill(sailKn), ...Array(20).fill(40)], t0);
const one = (boat) => rankDay([{ sessionId: 's', boatNo: '1', ...boat }])[0];

test('window・除外なし(null・空配列)は今までと同じ結果(既存 4 件の入力)', () => {
  const spike = Array(30).fill(2); spike[14] = 40; spike[15] = 40;
  const inputs = [
    track(Array(30).fill(6)), track(spike), track(Array(30).fill(12)),
    track([...Array(10).fill(0.5), ...Array(20).fill(6)]),
    track(Array(20).fill(4)), track(Array(20).fill(9)), [], track([6, 6, 6]),
  ];
  for (const points of inputs) {
    const base = one({ points });
    assert.deepEqual(one({ points, window: null, excludedIntervals: [] }), base);
    assert.deepEqual(one({ points, window: undefined, excludedIntervals: undefined }), base);
    // アプリの艇は rankingInput を通しても何もかからない。
    assert.deepEqual(one(rankingInput({ started_ms: T0 }, { points, excludedIntervals: [{ lo: T0, hi: T0 + 5000 }] }, { mode: 'absolute', crop: { start: T0 + 1000, end: T0 + 3000 } })), base);
  }
});

test('absolute の crop で前後の車の移動を除く: 最高速は約 6 kn、topAtMs は crop 内、距離は crop 内の分', () => {
  const points = withCar();
  const all = one({ points });
  assert.ok(all.topSpeedKn > 30, 'crop なしでは車の速度が出る');
  const cropState = { mode: 'absolute', crop: { start: T0 + 20_000, end: T0 + 80_000 } };
  const r = one(rankingInput({ started_ms: null }, { points }, cropState));
  near(r.topSpeedKn, 6);
  assert.ok(r.topAtMs >= T0 + 20_000 && r.topEndMs <= T0 + 80_000);
  near(r.avgSailingKn, 6);
  near(r.distanceM, 6 * KN * 60, 1);
});

test('elapsed の crop は艇ごとの tRange.start 基準。tRange が無ければ先頭の点', () => {
  const tA = T0; const tB = T0 + 300_000; // 開始が 5 分違う 2 艇
  const a = withCar(tA, 5); const b = withCar(tB, 7);
  const cropState = { mode: 'elapsed', crop: { start: 20_000, end: 80_000 } };
  const ra = one(rankingInput({ started_ms: null }, { points: a, tRange: { start: tA, end: tA + 100_000 } }, cropState));
  const rb = one(rankingInput({ started_ms: null }, { points: b }, cropState)); // tRange なし → 先頭の点
  near(ra.topSpeedKn, 5); near(rb.topSpeedKn, 7);
  assert.ok(ra.topAtMs >= tA + 20_000 && ra.topEndMs <= tA + 80_000);
  assert.ok(rb.topAtMs >= tB + 20_000 && rb.topEndMs <= tB + 80_000);
  assert.deepEqual(cropWindow(cropState, { tRange: { start: 1000 }, points: [{ t: 5000 }] }), { lo: 21_000, hi: 81_000 });
  assert.deepEqual(cropWindow(cropState, { points: [{ t: 5000 }] }), { lo: 25_000, hi: 85_000 });
  assert.deepEqual(cropWindow({ crop: { start: 10, end: 20 } }), { lo: 10, hi: 20 }); // mode なしは absolute
});

test('cropWindow は不正・未設定の crop で null(全体)', () => {
  const tr = { tRange: { start: T0 }, points: [{ t: T0 }] };
  for (const st of [
    undefined, {}, { mode: 'absolute' }, { crop: null }, { crop: 5 }, { crop: 'x' }, { crop: [] },
    { crop: { start: 0, end: 0 } }, { crop: { start: 10, end: 5 } }, { crop: { start: 5, end: 5 } },
    { crop: { start: '1', end: '2' } }, { crop: { start: NaN, end: 10 } }, { crop: { start: 0, end: Infinity } },
    { mode: 'elapsed', crop: { start: 0, end: 0 } },
  ]) assert.equal(cropWindow(st, tr), null, JSON.stringify(st));
  assert.equal(cropWindow({ mode: 'elapsed', crop: { start: 0, end: 10 } }, { points: [] }), null); // 基準時刻なし
  assert.equal(cropWindow({ mode: 'elapsed', crop: { start: 0, end: 10 } }, null), null);
});

test('excludedIntervals をまたぐ区間は距離にも 10 秒窓にも入らない。不正要素は無視、空配列は不変', () => {
  // 30 秒 6 kn → 1 秒だけ記録の穴(100 kn 相当の跳び) → 30 秒 6 kn。穴の区間を除外する。
  const points = track([...Array(30).fill(6), 100, ...Array(30).fill(6)]);
  const gap = { lo: T0 + 30_200, hi: T0 + 30_800, code: 'gap' };
  const base = one({ points });
  assert.ok(base.topSpeedKn > 10);
  const r = one({ points, excludedIntervals: [gap] });
  near(r.topSpeedKn, 6);
  near(r.distanceM, 6 * KN * 60, 1);
  assert.ok(r.topEndMs <= T0 + 30_000 || r.topAtMs >= T0 + 31_000, '窓は区切りの中');
  assert.equal(rankingRuns(points, { excludedIntervals: [gap] }).length, 2);
  // 不正な要素は無視(lo・hi が数でない・hi <= lo・null)。
  const bad = [null, 5, { lo: 'a', hi: T0 + 40_000 }, { lo: T0 + 40_000, hi: T0 + 30_000 }, { lo: T0 + 30_000, hi: T0 + 30_000 }, { lo: NaN, hi: 1 }, {}];
  assert.deepEqual(one({ points, excludedIntervals: bad }), base);
  assert.deepEqual(one({ points, excludedIntervals: [] }), base);
  assert.deepEqual(rankingRuns(points, { excludedIntervals: bad }), [points]);
});

test('全区切りが 10 秒未満なら区切りごとの全体平均の最大値', () => {
  // 8 秒 5 kn → 穴 → 8 秒 7 kn。どの区切りにも 10 秒窓が無い。
  const points = track([...Array(8).fill(5), 100, ...Array(8).fill(7)]);
  const r = one({ points, excludedIntervals: [{ lo: T0 + 8_200, hi: T0 + 8_800 }] });
  near(r.topSpeedKn, 7);
  assert.equal(r.topAtMs, T0 + 9_000);
  assert.equal(r.topEndMs, T0 + 17_000);
  near(r.distanceM, (5 + 7) * KN * 8, 1);
});

test('rankingInput: アプリの艇には何もかけず、Web の艇には crop と除外区間を付ける', () => {
  const tr = { points: withCar(), tRange: { start: T0 }, excludedIntervals: [{ lo: T0 + 1, hi: T0 + 2 }] };
  const cropState = { mode: 'absolute', crop: { start: T0 + 20_000, end: T0 + 80_000 } };
  assert.deepEqual(Object.keys(rankingInput({ started_ms: T0 }, tr, cropState)), ['points']);
  const w = rankingInput({ started_ms: null }, tr, cropState);
  assert.deepEqual(w.window, { lo: T0 + 20_000, hi: T0 + 80_000 });
  assert.deepEqual(w.excludedIntervals, tr.excludedIntervals);
  // 旧データ(除外区間の項目なし・crop なし)は何もかけない。記録の穴の推定もしない。
  const legacy = rankingInput({ started_ms: null }, { points: tr.points }, null);
  assert.equal(legacy.window, null);
  assert.deepEqual(legacy.excludedIntervals, []);
  assert.deepEqual(one(legacy), one({ points: tr.points }));
  const noTrack = rankingInput({ started_ms: null }, null, cropState);
  assert.deepEqual(noTrack.points, []);
  assert.deepEqual(noTrack.excludedIntervals, []);
  assert.equal(one(noTrack).topAtMs, null);
});

test('crop 内の点が 0 個(crop と重ならない)Web の艇は全体、1 個なら 0 kn', () => {
  const points = withCar();
  const all = one({ points });
  // 軌跡より後の crop・点と点の間だけの crop は 1 点も重ならない → 全体。
  assert.deepEqual(one({ points, window: { lo: T0 + 500_000, hi: T0 + 600_000 } }), all);
  assert.deepEqual(one({ points, window: { lo: T0 + 30_100, hi: T0 + 30_900 } }), all);
  // 1 点だけ重なる → crop をかける(区間が無いので 0)。
  const r = one({ points, window: { lo: T0 + 30_000, hi: T0 + 30_500 } });
  assert.equal(r.topSpeedKn, 0);
  assert.equal(r.topAtMs, null);
  assert.equal(r.distanceM, 0);
  // 境界の点は含む(lo <= t <= hi)。
  assert.deepEqual(rankingRuns(points, { window: { lo: T0 + 20_000, hi: T0 + 22_000 } }).map((run) => run.map((p) => p.t)), [[T0 + 20_000, T0 + 21_000, T0 + 22_000]]);
  assert.deepEqual(rankingRuns([], { window: { lo: 0, hi: 1 } }), []);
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

test('ranking API: Web の艇は器の crop 内、アプリの艇は今と同じ。crop {0,0} なら Web の艇も全体', { skip }, async () => {
  const t = await startApi();
  try {
    const a = t.mkUser(); const b = t.mkUser();
    const org = t.mkOrg(a, b);
    const hd = { 'x-sailviz-org': org.id };
    const url = `/api/orgs/${org.id}/practice/2026-10-26/ranking`;
    const crop = { start: T0 + 20_000, end: T0 + 80_000 };
    // Web 版で取り込んだ器(absolute の crop あり。前後に車での移動が残った軌跡)。
    const proj = {
      version: 3, mode: 'absolute', accuracyFilter: true, crop, events: [], marks: [], pins: [], videos: [], reflections: [],
      tracks: [{ id: 'Location.csv', name: '1', color: '#e6194B', visible: true, source: { boatNumber: '1111' }, points: withCar() }],
    };
    const { id: pdId } = t.repo.createProject(proj, { name: 'sailviz-20261026-0900.sailviz.json', orgId: org.id });
    const webId = t.db.prepare('SELECT id FROM rec_sessions WHERE practice_day_id = ?').get(pdId).id;
    // 同じ日にアプリで記録した艇(同じ形の点列。crop はかけない)。
    const app = await t.recordFull(a, { visibility: 'org', boatNo: '2222' }, hd);
    setTrack(t, app.s.id, withCar(T0, 7));

    const get = async () => {
      const r = await t.call('GET', url, b.tok, undefined, hd);
      assert.equal(r.status, 200);
      return r.json();
    };
    const body = await get();
    assert.equal(body.length, 2);
    for (const row of body) assert.deepEqual(Object.keys(row).sort(), ['avgSailingKn', 'boatNo', 'distanceM', 'sessionId', 'topAtMs', 'topEndMs', 'topSpeedKn']);
    const web = body.find((x) => x.sessionId === webId);
    const appRow = body.find((x) => x.sessionId === app.s.id);
    assert.equal(web.boatNo, '1111');
    near(web.topSpeedKn, 6);
    assert.ok(web.topAtMs >= crop.start && web.topEndMs <= crop.end);
    near(web.distanceM, 6 * KN * 60, 1);
    assert.deepEqual(appRow, rankDay([{ sessionId: app.s.id, boatNo: '2222', points: withCar(T0, 7) }])[0]);
    assert.ok(appRow.topSpeedKn > 30, 'アプリの艇は crop 外(車の移動)も含めた今までどおりの値');
    assert.deepEqual(body.map((x) => x.sessionId), [app.s.id, webId]);

    // crop を {0,0}(未設定)にすると Web の艇も全体。
    t.db.prepare(`UPDATE practice_days SET web_state = json_set(web_state, '$.crop', json('{"start":0,"end":0}')) WHERE id = ?`).run(pdId);
    const web2 = (await get()).find((x) => x.sessionId === webId);
    assert.deepEqual(web2, rankDay([{ sessionId: webId, boatNo: '1111', points: withCar() }])[0]);
    assert.deepEqual(t.sessions.cropStateOf(pdId), { mode: 'absolute', crop: { start: 0, end: 0 } });
    // 壊れた web_state・無い器は null(ランキングは全体で計算される)。
    t.db.prepare(`UPDATE practice_days SET web_state = '{broken' WHERE id = ?`).run(pdId);
    assert.equal(t.sessions.cropStateOf(pdId), null);
    assert.equal(t.sessions.cropStateOf('pd_none'), null);
    assert.deepEqual((await get()).find((x) => x.sessionId === webId), web2);
  } finally { await t.close(); }
});

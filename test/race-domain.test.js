// test/race-domain.test.js — レースの規則(016。純関数): 状態・読める・管理できる・フィニッシュ線の交差・旋回の検出・結果の並び・入力の検証。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  raceStatus, raceWindow, canReadRace, canManageRace, entryName, escapeLike, finishCrossingMs, detectTurns, analyzeTrack,
  rankResults, thinPoints, cleanPoints, validateRaceCreate, validateRacePatch, validateFinishLine, validateEntryCreate,
  validateEntryPatch, validateLivePoints, validateFinish, validatePenalty, validateVideoShare,
  RACE_MAX_MS, RACE_PRE_MS, TRACK_POINTS_MAX,
} from '../server/domain/race.js';
import { anonymous, user, legacySharedPrincipal } from '../server/domain/policy.js';
import { path, circle, M_PER_DEG } from './helpers/raceTracks.js';

const ok = (r) => { assert.equal(r.ok, true, JSON.stringify(r)); return r.value; };
const ng = (r) => { assert.equal(r.ok, false); assert.equal(typeof r.message, 'string'); assert.ok(r.message.length > 0); };
const H = 3600_000;

// ---- 状態 ----

test('raceStatus: 開始前は upcoming、開始ちょうどから live、終了の操作か 12 時間を過ぎたら ended', () => {
  const r = { startsAt: 1000 * H, endedAt: null };
  assert.equal(raceStatus(r, r.startsAt - 1), 'upcoming');
  assert.equal(raceStatus(r, r.startsAt), 'live');
  assert.equal(raceStatus(r, r.startsAt + RACE_MAX_MS), 'live'); // ちょうど 12 時間はまだ live
  assert.equal(raceStatus(r, r.startsAt + RACE_MAX_MS + 1), 'ended');
  const ended = { startsAt: 1000 * H, endedAt: 1000 * H + 3 * H };
  assert.equal(raceStatus(ended, ended.startsAt + H), 'ended'); // 終了の操作が入ったら、時間が残っていても ended
  assert.equal(raceStatus(ended, ended.startsAt - 1), 'upcoming'); // 開始前の判定が先
});

test('raceWindow: 開始の 30 分前から、終了(無ければ開始 + 12 時間)まで', () => {
  assert.deepEqual(raceWindow({ startsAt: 1000, endedAt: null }), { from: 1000 - RACE_PRE_MS, to: 1000 + RACE_MAX_MS });
  assert.deepEqual(raceWindow({ startsAt: 1000, endedAt: 5000 }), { from: 1000 - RACE_PRE_MS, to: 5000 });
});

// ---- 読める・管理できる ----

const MEMBER = user('u_m', ['o1'], 'o1');
const ADMIN = user('u_a', ['o1'], 'o1');
const OTHER_ORG = user('u_o', ['o2'], 'o2');
const LONER = user('u_l', [], null);

test('canReadRace: public はログインした全員、org はその組織の部員だけ。未ログイン・共有ログイン・所属外の組織ヘッダは読めない', () => {
  const pub = { visibility: 'public', orgId: null };
  const org = { visibility: 'org', orgId: 'o1' };
  assert.equal(canReadRace(LONER, pub), true);
  assert.equal(canReadRace(anonymous(), pub), false);
  assert.equal(canReadRace(legacySharedPrincipal({ orgId: 'o1', canWrite: true }), pub), false);
  assert.equal(canReadRace({ ...LONER, orgForbidden: true }, pub), false);
  assert.equal(canReadRace(MEMBER, org), true);
  assert.equal(canReadRace(OTHER_ORG, org), false);
  assert.equal(canReadRace(LONER, org), false);
  assert.equal(canReadRace(anonymous(), org), false);
  assert.equal(canReadRace(MEMBER, null), false);
  assert.equal(canReadRace(MEMBER, { visibility: 'org', orgId: null }), false); // 組織の無い org は誰も読めない
  assert.equal(canReadRace(MEMBER, { visibility: 'weird', orgId: 'o1' }), false); // 知らない公開範囲は拒否
});

test('canManageRace: 作成者か、主催組織の管理者だけ', () => {
  const race = { createdByUserId: 'u_c', orgId: 'o1' };
  const creator = user('u_c', [], null);
  assert.equal(canManageRace(creator, race), true);
  assert.equal(canManageRace(ADMIN, race, { isOrgAdmin: true }), true);
  assert.equal(canManageRace(MEMBER, race, { isOrgAdmin: false }), false);
  assert.equal(canManageRace(MEMBER, race), false);
  // 主催組織が無いレースでは、管理者の印があっても管理者にはならない
  assert.equal(canManageRace(ADMIN, { createdByUserId: 'x', orgId: null }, { isOrgAdmin: true }), false);
  // 作った人が退会した(null)レースを、userId が null の主体が管理することはない
  assert.equal(canManageRace(user(null, [], null), { createdByUserId: null, orgId: null }), false);
  assert.equal(canManageRace(anonymous(), race, { isOrgAdmin: true }), false);
  assert.equal(canManageRace(creator, null), false);
});

test('entryName: 未設定(null)はアカウント名、空文字は出さない、設定があればそれ', () => {
  assert.equal(entryName({ displayName: null, userId: 'u1', accountName: '村瀬 礼' }), '村瀬 礼');
  assert.equal(entryName({ displayName: '', userId: 'u1', accountName: '村瀬 礼' }), null);
  assert.equal(entryName({ displayName: 'M.R', userId: 'u1', accountName: '村瀬 礼' }), 'M.R');
  // アカウント名が空なら、表示名の補い(ユーザー + 4 文字。メールの @ 前は使わない)
  assert.match(entryName({ displayName: null, userId: 'u1', accountName: '  ' }), /^ユーザー[0-9a-f]{4}$/);
});

test('escapeLike: % _ \\ をエスケープする', () => {
  assert.equal(escapeLike('50%_off\\'), '50\\%\\_off\\\\');
  assert.equal(escapeLike('秋'), '秋');
});

// ---- フィニッシュの線 ----

// 南北の線(経度 139.001)。点 A(139.000, t=0)→ B(139.002, t=2000)は線の真ん中で交わる。
const LINE = [[35.002, 139.001], [35.000, 139.001]];
const pt = (t, lon, lat = 35.001) => ({ t, lat, lon });
// 交わりの補間・向き・startsAt・壊れた点の規則だけを見るテストは、線から離れる条件(300 m)を付けずに呼ぶ(航跡が 100 m 前後で足りる)。
const crossing = (points, line, startsAt) => finishCrossingMs(points, line, startsAt, { minAwayM: 0 });

test('finishCrossingMs: 隣り合う 2 点が線分と交わる時刻を、2 点の間で線形補間する', () => {
  assert.equal(crossing([pt(0, 139.000), pt(2000, 139.002)], LINE, 0), 1000);
  assert.equal(crossing([pt(0, 139.0005), pt(4000, 139.0015)], LINE, 0), 2000);
  // 25% の位置: 139.0 → 139.004 で 139.001 は 1/4
  assert.equal(crossing([pt(1000, 139.000), pt(5000, 139.004)], LINE, 0), 2000);
  // 逆向きでも交わる。時刻は整数 ms に丸める(1001 ms の 1/3 は 333.67 → 334)
  assert.equal(crossing([pt(0, 139.002), pt(1000, 139.000)], LINE, 0), 500);
  assert.equal(crossing([pt(0, 139.000), pt(1001, 139.003)], LINE, 0), 334);
});

test('finishCrossingMs: startsAt より前の交差は数えず、以後で最初の交差を返す', () => {
  const track = [pt(0, 139.000), pt(2000, 139.002), pt(4000, 139.000), pt(6000, 139.002)]; // 1000・3000・5000 で交差
  assert.equal(crossing(track, LINE, 0), 1000);
  assert.equal(crossing(track, LINE, 1001), 3000);
  assert.equal(crossing(track, LINE, 3000), 3000); // ちょうど startsAt は以後に含む
  assert.equal(crossing(track, LINE, 5001), null);
});

test('finishCrossingMs: 線分の外・平行・届かない航跡は null。線上の点はその時刻', () => {
  assert.equal(crossing([pt(0, 139.000, 35.005), pt(2000, 139.002, 35.005)], LINE, 0), null); // 線分の北を通る(線の延長とは交わる)
  assert.equal(crossing([pt(0, 139.000), pt(2000, 139.0009)], LINE, 0), null); // 届かない
  assert.equal(crossing([pt(0, 139.0005, 35.000), pt(2000, 139.0005, 35.002)], LINE, 0), null); // 線と平行
  assert.equal(crossing([pt(0, 139.000), pt(3000, 139.001), pt(6000, 139.002)], LINE, 0), 3000); // 点が線の上
  assert.equal(crossing([pt(0, 139.000)], LINE, 0), null); // 1 点だけ
  assert.equal(crossing([], LINE, 0), null);
  assert.equal(crossing([pt(0, 139.000), pt(2000, 139.002)], null, 0), null);
});

test('finishCrossingMs: 時刻順でなくても、同じ時刻の点があっても、壊れた点があっても読める', () => {
  const track = [pt(2000, 139.002), { t: 500, lat: NaN, lon: 139.0 }, pt(0, 139.000), pt(0, 139.0), pt(2000, 139.002)];
  assert.equal(crossing(track, LINE, 0), 1000);
  assert.deepEqual(cleanPoints(track).map((p) => p.t), [0, 2000]);
});

// 線(経度 139.001 の南北 222 m)から東に x m の点。緯度は線の真ん中。
const M_PER_LON = ((6_371_000 * Math.PI) / 180) * Math.cos((35.001 * Math.PI) / 180); // 実装と同じ地球半径
const xe = (t, x, lat = 35.001) => ({ t, lat, lon: 139.001 + x / M_PER_LON });

test('finishCrossingMs: 線から 300 m 以上離れる前の交差は数えない。スタートとフィニッシュが同じ線でも、スタートの通過はフィニッシュでない', () => {
  const startsAt = 10_000;
  // 開始の前に線の西 60 m。開始の直後(10500 ms)に線を東へ通過(スタート)。東 400 m まで行って戻り、西へ通過(フィニッシュ)
  const track = [xe(0, -60), xe(10_000, -10), xe(12_000, 30), xe(40_000, 200), xe(80_000, 400), xe(120_000, 100), xe(130_000, -40)];
  assert.equal(finishCrossingMs(track, LINE, startsAt), Math.round(120_000 + (10_000 * 100) / 140)); // 127143: スタートの 10500 ではない
  assert.equal(finishCrossingMs(track, LINE, startsAt, { minAwayM: 0 }), 10_500); // 離れる条件を付けなければスタートが先に出る
  assert.equal(finishCrossingMs(track, LINE, startsAt, { minAwayM: 500 }), null); // 最も離れたのが 400 m
});

test('finishCrossingMs: 300 m まで離れない航跡は、何度線を通ってもフィニッシュなし', () => {
  const near = [xe(10_000, -50), xe(12_000, 50), xe(30_000, 250), xe(50_000, 20), xe(60_000, -50), xe(70_000, 60), xe(80_000, -20)];
  assert.equal(finishCrossingMs(near, LINE, 10_000), null);
  assert.equal(finishCrossingMs([xe(10_000, -50), xe(12_000, 50), xe(30_000, 299), xe(60_000, -50)], LINE, 10_000), null); // 299 m
  assert.equal(finishCrossingMs([xe(10_000, -50), xe(12_000, 50), xe(30_000, 301), xe(60_000, -50)], LINE, 10_000), 30_000 + Math.round((30_000 * 301) / 351)); // 301 m 離れた点から戻る途中で 0 m を通る
});

test('finishCrossingMs: startsAt より前に離れていても、離れたと数えない。距離は線分までの距離(線の延長ではない)', () => {
  // 開始の前に 500 m 離れていて、開始の直前から近づいて通過 → スタートの通過で、フィニッシュではない
  const before = [xe(0, -500), xe(9_000, -20), xe(12_000, 40)];
  assert.equal(finishCrossingMs(before, LINE, 10_000), null);
  // 線分の北の端から 334 m 離れた点(線の延長上の距離は 91 m)で、離れたことになる
  const north = [xe(0, -91, 35.005), xe(20_000, -91, 35.0015), xe(22_000, 91, 35.0015)];
  assert.equal(finishCrossingMs(north, LINE, 0), 21_000);
  // 線の延長が通る場所だけで離れても(線分の北に 91 m 西ではなく、線の延長上の北 500 m)、距離は端までなので離れたことになる
  const along = [xe(0, 0, 35.0065), xe(20_000, -50), xe(22_000, 50)];
  assert.equal(finishCrossingMs(along, LINE, 0), 21_000);
  // 反対に、線分の近く(延長の遠くではなく)にいるだけなら、離れたとは言わない
  assert.equal(finishCrossingMs([xe(0, -100), xe(2_000, 100)], LINE, 0), null);
});

// ---- 旋回 ----

const kinds = (turns) => turns.map((x) => x.kind);

test('detectTurns: まっすぐ進むだけなら旋回なし。点が足りなくても空', () => {
  assert.deepEqual(detectTurns(path([{ secs: 120 }])), []);
  assert.deepEqual(detectTurns([]), []);
  assert.deepEqual(detectTurns(path([{ secs: 1 }])), []);
});

test('detectTurns: 30 秒以内の 360° は turn360(右回りも左回りも)。終わりの時刻と位置を返す', () => {
  const pts = path([{ secs: 20 }, circle(25), { secs: 20 }]);
  const turns = detectTurns(pts);
  assert.deepEqual(kinds(turns), ['turn360']);
  const at = pts.find((p) => p.t === turns[0].t);
  assert.ok(at, '旋回の時刻は航跡の点の時刻');
  assert.equal(turns[0].lat, at.lat); assert.equal(turns[0].lon, at.lon);
  assert.ok(turns[0].t > 20_000 && turns[0].t <= 45_000, `旋回の中で検出される: ${turns[0].t}`);
  assert.deepEqual(kinds(detectTurns(path([{ secs: 20 }, circle(25, 1, -1), { secs: 20 }]))), ['turn360']);
});

test('detectTurns: 330° に満たない・30 秒で回りきらない旋回は数えない', () => {
  assert.deepEqual(detectTurns(path([{ secs: 10 }, { secs: 25, rate: 300 / 25 }, { secs: 10 }])), []); // 300°
  assert.deepEqual(detectTurns(path([{ secs: 10 }, circle(45), { secs: 10 }])), []); // 360° を 45 秒(30 秒では 240°)
  assert.deepEqual(detectTurns(path([{ secs: 10 }, { secs: 30, rate: 11.5 }, { secs: 10 }])).length, 1); // 30 秒で 345° は数える
});

test('detectTurns: 60 秒以内の 690° 以上は turn720 の 1 件。中の 360 を二重に数えない', () => {
  assert.deepEqual(kinds(detectTurns(path([{ secs: 20 }, circle(50, 2), { secs: 20 }]))), ['turn720']);
  // 360 のすぐあとにもう 360(間 5 秒)も、720 の 1 件
  assert.deepEqual(kinds(detectTurns(path([{ secs: 20 }, circle(25), { secs: 5 }, circle(25), { secs: 20 }]))), ['turn720']);
  // 1080°(3 回転)は 720 のあとに残りの 360
  assert.deepEqual(kinds(detectTurns(path([{ secs: 20 }, circle(75, 3), { secs: 20 }]))), ['turn720', 'turn360']);
});

test('detectTurns: 間があいた 360 が 2 回は turn360 が 2 件。逆回りの 360 の続きも別々', () => {
  assert.deepEqual(kinds(detectTurns(path([{ secs: 20 }, circle(25), { secs: 60 }, circle(25), { secs: 20 }]))), ['turn360', 'turn360']);
  const sTurn = path([{ secs: 20 }, circle(25, 1, 1), circle(25, 1, -1), { secs: 20 }]); // 正味は 0°
  assert.deepEqual(kinds(detectTurns(sTurn)), ['turn360', 'turn360']);
});

test('detectTurns: 速度 0.5 m/s 未満の区間は見ない(その場で小さく回っても旋回にしない)。速ければ数える', () => {
  // 半径 1 m・30 秒で一周 = 約 0.21 m/s
  const around = (r, secs) => {
    const out = [];
    for (let i = 0; i <= secs; i++) {
      const a = (2 * Math.PI * i) / secs;
      out.push({ t: i * 1000, lat: 35 + (r * Math.cos(a)) / M_PER_DEG, lon: 139 + (r * Math.sin(a)) / (M_PER_DEG * Math.cos((35 * Math.PI) / 180)) });
    }
    return out;
  };
  assert.deepEqual(detectTurns(around(1, 30)), []);
  assert.deepEqual(kinds(detectTurns(around(10, 30))), ['turn360']); // 約 2.1 m/s
  // 境界: 半径 r・30 秒で 0.5 m/s ちょうど付近(r = 0.5 * 30 / 2π ≈ 2.39 m)の下と上
  assert.deepEqual(detectTurns(around(2.3, 30)), []);
  assert.deepEqual(kinds(detectTurns(around(2.6, 30))), ['turn360']);
});

test('detectTurns: 時刻順でない・同じ時刻・壊れた点があっても同じ結果', () => {
  const pts = path([{ secs: 20 }, circle(25), { secs: 20 }]);
  const messy = [...pts].reverse().concat([{ ...pts[3] }, { t: 99_999, lat: NaN, lon: 1 }]);
  assert.deepEqual(detectTurns(messy), detectTurns(pts));
});

// ---- 1 艇の解析 ----

test('analyzeTrack: スタート前とフィニッシュ後の旋回は数えず、レース中だけ数える。フィニッシュ時刻は線の交差', () => {
  // 開始 = 60 秒目。スタート前に 1 周(0〜25 秒)、レース中に 1 周(100〜125 秒)、フィニッシュの線を越えたあとに 1 周
  const startsAt = 60_000;
  const pts = path([circle(25), { secs: 75 }, circle(25), { secs: 40 }, { secs: 5 }, circle(25), { secs: 20 }]);
  // 線: 125 秒 + 40 秒 = 165 秒の点と次の点の真ん中
  const a = pts[165]; const b = pts[166];
  const line = [[a.lat + 0.0005, (a.lon + b.lon) / 2], [a.lat - 0.0005, (a.lon + b.lon) / 2]];
  const endsAt = 1_000_000;
  const r = analyzeTrack({ points: pts, startsAt, endsAt, finishLine: line });
  assert.equal(r.finishedMs, 165_500);
  assert.deepEqual(kinds(r.turns), ['turn360']);
  assert.ok(r.turns[0].t > 100_000 && r.turns[0].t < 130_000, `レース中の旋回: ${r.turns[0].t}`);
  // 線が無ければ、フィニッシュなし。旋回は開始以後の全部(レース中 + 線のあとの 1 周)
  const noLine = analyzeTrack({ points: pts, startsAt, endsAt, finishLine: null });
  assert.equal(noLine.finishedMs, null);
  assert.equal(noLine.turns.length, 2);
  // レースの終わり(endsAt)より後の旋回も見ない
  assert.equal(analyzeTrack({ points: pts, startsAt, endsAt: 130_000, finishLine: null }).turns.length, 1);
  // 交わらない航跡
  assert.deepEqual(analyzeTrack({ points: pts.slice(0, 50), startsAt, endsAt, finishLine: line }).finishedMs, null);
});

// ---- 点の多い航跡 ----

test('detectTurns: 旋回が多くても、点の数に比例する時間で終わる(点ごとに前の旋回を全部は見ない)', () => {
  // 10 Hz で 1 歩ごとに 90° 曲がり続ける 32 万点(旋回 4 万件)。点ごとに前の旋回を全部見ると 5 秒ほどかかる。
  const dLat = 0.5 / M_PER_DEG; const dLon = 0.5 / (M_PER_DEG * Math.cos((35 * Math.PI) / 180));
  const dirs = [[dLat, 0], [0, dLon], [-dLat, 0], [0, -dLon]];
  let lat = 35; let lon = 139;
  const pts = Array.from({ length: 320_000 }, (_, i) => {
    const p = { t: i * 100, lat, lon };
    lat += dirs[i % 4][0]; lon += dirs[i % 4][1];
    return p;
  });
  const from = performance.now();
  const turns = detectTurns(pts);
  const ms = performance.now() - from;
  assert.equal(turns.length, 40_000);
  assert.ok(ms < 2500, `${Math.round(ms)} ms`);
});

test('analyzeTrack: 旋回の検出は 2 万点まで間引いた点で行い、フィニッシュは全部の点で判定する', () => {
  // 10 Hz・約 10 万点。50 秒目から 25 秒で 1 周。8000 秒の直後の 1 点だけが北へ飛び出して線を越える。
  const pts = path([{ secs: 500 }, circle(250), { secs: 100_000 }], { speed: 0.5 }).map((p) => ({ ...p, t: p.t / 10 }));
  const spike = 80_001;
  pts[spike] = { ...pts[spike], lat: 35.011 };
  const line = [[35.01, pts[spike].lon - 0.001], [35.01, pts[spike].lon + 0.001]];
  assert.ok(!thinPoints(pts, 20_000).includes(pts[spike]), '間引くと、線を越える点は残らない');
  const r = analyzeTrack({ points: pts, startsAt: 0, endsAt: 20_000_000, finishLine: line });
  assert.equal(r.finishedMs, finishCrossingMs(pts, line, 0));
  assert.ok(r.finishedMs > 8_000_000 && r.finishedMs < 8_000_100, `${r.finishedMs}`);
  const racing = pts.filter((p) => p.t <= r.finishedMs);
  assert.notDeepEqual(detectTurns(thinPoints(racing, 20_000)), detectTurns(racing)); // 間引いたかどうかが結果で分かる航跡
  assert.deepEqual(r.turns, detectTurns(thinPoints(racing, 20_000)));
  assert.deepEqual(kinds(r.turns), ['turn360']);
});

// ---- 結果の並び ----

const E = (entryId, finishedMs, over = {}) => ({ entryId, boatNo: entryId, name: null, finishedMs, penaltyCount: 0, joinedAt: 1, ...over });

test('rankResults: フィニッシュの早い順。同時刻は同順位(1・1・3)で、差は先頭からの差', () => {
  const rows = rankResults([E('c', 3000), E('a', 1000), E('b', 1000), E('d', 2000)], 400);
  assert.deepEqual(rows.map((r) => [r.entryId, r.rank, r.elapsedMs, r.gapMs]), [
    ['a', 1, 600, 0], ['b', 1, 600, 0], ['d', 3, 1600, 1000], ['c', 4, 2600, 2000],
  ]);
});

test('rankResults: フィニッシュの無い艇は最後で順位 null(参加の早い順)。ペナルティの数は時間に足さない', () => {
  const rows = rankResults([
    E('x', null, { joinedAt: 5 }), E('y', 5000, { penaltyCount: 3 }), E('w', null, { joinedAt: 2 }), E('z', 4000, { penaltyCount: 0 }),
  ], 0);
  assert.deepEqual(rows.map((r) => [r.entryId, r.rank, r.finishedMs, r.elapsedMs, r.gapMs, r.penaltyCount]), [
    ['z', 1, 4000, 4000, 0, 0], ['y', 2, 5000, 5000, 1000, 3], ['w', null, null, null, null, 0], ['x', null, null, null, null, 0],
  ]);
  assert.deepEqual(rankResults([], 0), []);
  assert.deepEqual(rankResults([E('a', null)], 0).map((r) => r.rank), [null]);
  // 同時刻は参加の早い順(rank は同じ)
  assert.deepEqual(rankResults([E('b', 10, { joinedAt: 9 }), E('a', 10, { joinedAt: 3 })], 0).map((r) => r.entryId), ['a', 'b']);
});

// ---- 点の間引き ----

test('thinPoints: 1500 点以下はそのまま、超えたら等間隔に間引いて最初と最後を残す', () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ t: i }));
  const few = mk(1500);
  assert.equal(thinPoints(few), few);
  const thin = thinPoints(mk(20_001));
  assert.equal(thin.length, TRACK_POINTS_MAX);
  assert.equal(thin[0].t, 0); assert.equal(thin[thin.length - 1].t, 20_000);
  assert.ok(thin.every((p, i) => i === 0 || p.t > thin[i - 1].t), '時刻は増え続ける');
  assert.equal(thinPoints(mk(1501)).length, 1500);
  assert.equal(thinPoints(mk(10), 4).length, 4);
});

// ---- 入力の検証 ----

test('validateRaceCreate: name・startsAt・visibility は必須。ほかは任意で、空文字は null', () => {
  assert.deepEqual(ok(validateRaceCreate({ name: ' 秋の練習レース #4 ', startsAt: 5000, visibility: 'public' })), {
    name: '秋の練習レース #4', startsAt: 5000, visibility: 'public', venue: null, className: null, venueLat: null, venueLon: null, finishLine: null,
  });
  const full = ok(validateRaceCreate({
    name: 'n', startsAt: 0, visibility: 'org', venue: ' 江の島沖 ', className: '470級', venueLat: 35.3, venueLon: 139.48,
    finishLine: [[35.3, 139.48], [35.301, 139.481]],
  }));
  assert.equal(full.venue, '江の島沖'); assert.equal(full.className, '470級'); assert.equal(full.venueLat, 35.3);
  assert.deepEqual(full.finishLine, [[35.3, 139.48], [35.301, 139.481]]);
  assert.equal(ok(validateRaceCreate({ name: 'n', startsAt: 1, visibility: 'org', venue: '', className: null })).venue, null);
  for (const b of [null, [], 'x', 5]) ng(validateRaceCreate(b));
  const base = { name: 'n', startsAt: 1, visibility: 'org' };
  for (const name of ['', '  ', 'a'.repeat(101), 5, null, undefined]) ng(validateRaceCreate({ ...base, name }));
  for (const startsAt of [undefined, null, '5', 1.5, -1, NaN, 5e12]) ng(validateRaceCreate({ ...base, startsAt }));
  for (const visibility of [undefined, 'private', 'ORG', '']) ng(validateRaceCreate({ ...base, visibility }));
  ng(validateRaceCreate({ ...base, venue: 'a'.repeat(101) }));
  ng(validateRaceCreate({ ...base, className: 'a'.repeat(41) }));
  ng(validateRaceCreate({ ...base, venueLat: 35 })); // 緯度だけは不可
  ng(validateRaceCreate({ ...base, venueLat: 91, venueLon: 0 }));
  ng(validateRaceCreate({ ...base, venueLat: 0, venueLon: 181 }));
});

test('validateFinishLine: [[lat,lon],[lat,lon]] で、同じ点でなく、範囲内', () => {
  assert.deepEqual(ok(validateFinishLine([[35, 139], [35.1, 139.1]])), [[35, 139], [35.1, 139.1]]);
  for (const v of [null, [], [[1, 2]], [[1, 2], [3, 4], [5, 6]], [[1, 2], [3]], [[1, 2], ['3', 4]], [[1, 2], [3, NaN]], [[91, 0], [0, 0]], [[0, 181], [0, 0]], [[1, 2], [1, 2]], 'x', {}]) ng(validateFinishLine(v));
});

test('validateRacePatch: 送ったキーだけ。finishLine は null で消せる。空の更新・片方だけの緯度経度は不可', () => {
  assert.deepEqual(ok(validateRacePatch({ name: ' x ' })), { name: 'x' });
  assert.deepEqual(ok(validateRacePatch({ finishLine: null })), { finishLine: null });
  assert.deepEqual(ok(validateRacePatch({ venue: '', className: null, startsAt: 9 })), { venue: null, className: null, startsAt: 9 });
  assert.deepEqual(ok(validateRacePatch({ venueLat: null, venueLon: null })), { venueLat: null, venueLon: null });
  assert.deepEqual(ok(validateRacePatch({ visibility: 'public' })), { visibility: 'public' }); // 変えられるかは呼び出し側
  ng(validateRacePatch({})); ng(validateRacePatch({ unknown: 1 })); ng(validateRacePatch(null));
  ng(validateRacePatch({ venueLon: 139 })); ng(validateRacePatch({ name: '' })); ng(validateRacePatch({ startsAt: 'x' }));
  ng(validateRacePatch({ finishLine: [[1, 2], [1, 2]] })); ng(validateRacePatch({ visibility: 'x' }));
});

test('validateEntryCreate・validateEntryPatch: 艇番 1〜20 字、表示名は null(アカウント名)・空(出さない)・40 字まで', () => {
  assert.deepEqual(ok(validateEntryCreate({ boatNo: ' 1234 ', displayName: '村瀬 礼' })), { boatNo: '1234', displayName: '村瀬 礼' });
  assert.deepEqual(ok(validateEntryCreate({ boatNo: '1' })), { boatNo: '1', displayName: null });
  assert.deepEqual(ok(validateEntryCreate({ boatNo: '1', displayName: null })), { boatNo: '1', displayName: null });
  assert.deepEqual(ok(validateEntryCreate({ boatNo: '1', displayName: '  ' })), { boatNo: '1', displayName: '' });
  for (const boatNo of ['', '  ', 'a'.repeat(21), 5, null, undefined]) ng(validateEntryCreate({ boatNo, displayName: 'x' }));
  for (const displayName of [5, 'a'.repeat(41), []]) ng(validateEntryCreate({ boatNo: '1', displayName }));
  ng(validateEntryCreate(null));
  assert.deepEqual(ok(validateEntryPatch({ sessionId: 's1' })), { sessionId: 's1' });
  assert.deepEqual(ok(validateEntryPatch({ sessionId: null, displayName: '' })), { sessionId: null, displayName: '' });
  assert.deepEqual(ok(validateEntryPatch({ boatNo: '2' })), { boatNo: '2' });
  ng(validateEntryPatch({})); ng(validateEntryPatch({ sessionId: 5 })); ng(validateEntryPatch({ sessionId: '' })); ng(validateEntryPatch({ boatNo: '' }));
  ng(validateEntryPatch(null));
});

test('validateLivePoints: 1〜200 点、1 点でも不正なら全部不可。speed は m/s(無ければ null)', () => {
  const p = (over = {}) => ({ t: 1000, lat: 35, lon: 139, speed: 2.5, ...over });
  assert.deepEqual(ok(validateLivePoints({ points: [p(), p({ t: 2000, speed: undefined }), p({ t: 3000, speed: null })] })).map((x) => x.speed), [2.5, null, null]);
  assert.equal(ok(validateLivePoints({ points: Array.from({ length: 200 }, (_, i) => p({ t: i })) })).length, 200);
  ng(validateLivePoints({ points: Array.from({ length: 201 }, (_, i) => p({ t: i })) }));
  for (const b of [null, {}, { points: [] }, { points: 'x' }, { points: [null] }, { points: [p(), p({ t: 1.5 })] }, { points: [p({ t: -1 })] },
    { points: [p({ lat: 91 })] }, { points: [p({ lon: 181 })] }, { points: [p({ lat: '35' })] }, { points: [p({ speed: -1 })] }, { points: [p({ speed: 'x' })] }, { points: [p({ speed: 101 })] }]) {
    ng(validateLivePoints(b));
  }
});

test('validateFinish・validatePenalty・validateVideoShare', () => {
  const race = { startsAt: 100_000 };
  assert.deepEqual(ok(validateFinish({ finishedMs: null }, race)), { finishedMs: null });
  assert.deepEqual(ok(validateFinish({ finishedMs: 100_000 }, race)), { finishedMs: 100_000 });
  assert.deepEqual(ok(validateFinish({ finishedMs: 100_000 + RACE_MAX_MS }, race)), { finishedMs: 100_000 + RACE_MAX_MS });
  for (const b of [{}, null, { finishedMs: 99_999 }, { finishedMs: 100_000 + RACE_MAX_MS + 1 }, { finishedMs: 1.5 }, { finishedMs: '5' }]) ng(validateFinish(b, race));
  assert.deepEqual(ok(validatePenalty({ entryId: 'e1', kind: 'turn360' }, race)), { entryId: 'e1', kind: 'turn360', t: null });
  assert.deepEqual(ok(validatePenalty({ entryId: 'e1', kind: 'other', t: 100_000 }, race)), { entryId: 'e1', kind: 'other', t: 100_000 });
  for (const b of [null, {}, { entryId: 'e1' }, { entryId: 'e1', kind: 'turn540' }, { kind: 'other' }, { entryId: 5, kind: 'other' },
    { entryId: 'e1', kind: 'other', t: 100_000 + RACE_MAX_MS + 1 }, { entryId: 'e1', kind: 'other', t: 100_000 - RACE_PRE_MS - 1 },
    { entryId: 'e1', kind: 'other', t: 1.5 }, { entryId: 'e1', kind: 'other', t: '5' }]) ng(validatePenalty(b, race));
  assert.deepEqual(ok(validateVideoShare({ videoId: 'v1' })), { videoId: 'v1' });
  for (const b of [null, {}, { videoId: '' }, { videoId: 5 }]) ng(validateVideoShare(b));
});

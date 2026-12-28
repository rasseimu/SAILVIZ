// test/race-first-finish-api.test.js — 1 着ゴールの時刻がある集計(020)・区切りと一緒に送る記号(UFD・BFD)・区切る前の線の下書き。合成データのみ。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { startApi, skip, T0 } from './helpers/apiHarness.js';
import { issueAuthToken } from '../server/accountAuth.js';

const RS = T0 + 3600_000;
const SEC = 1000;
const MIN = 60_000;
const HOUR = 3600_000;
const state = { now: RS + 8 * HOUR };
let h;
before(async () => { if (!skip) h = await startApi({ authOptions: { now: () => state.now } }); });
after(async () => { if (h) await h.close(); });

let useq = 0;
const mkU = () => {
  useq += 1;
  const u = h.accounts.createUser({ email: `first${useq}@example.test`, name: `選手${useq}`, passwordHash: 'x', now: T0 });
  h.accounts.markEmailVerified(u.id, T0);
  return { user: u, tok: issueAuthToken(h.accounts, u.id, T0).token };
};
const api = (method, p, u, body, headers) => h.call(method, p, u?.tok, body, headers);
const json = async (r, status = 200) => { assert.equal(r.status, status, `status ${r.status} ${await r.clone().text()}`); return r.json(); };
const mkRace = async (u, over = {}) => json(await api('POST', '/api/races', u, { name: '合成の大会', startsAt: RS, visibility: 'public', ...over }), 201);
const join = async (u, raceId) => { state.now += 1; return json(await api('POST', `/api/races/${raceId}/entries`, u, { boatNo: '1' }), 201); };
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

// 南北の線(経度 lon)を使う。[[t, x(m)]] の道のりを 1 秒おきの点にする(緯度は一定。東西だけに動く)。
const M = 1 / 111_320;
const lonM = M / Math.cos((35 * Math.PI) / 180);
const lineAt = (x) => [[35 - 200 * M, 139 + x * lonM], [35 + 200 * M, 139 + x * lonM]];
function points(way, lat = 35) {
  const out = [];
  for (let t = way[0][0]; t <= way[way.length - 1][0]; t += SEC) {
    const i = Math.max(1, way.findIndex(([b]) => b >= t));
    const [t1, x1] = way[i - 1]; const [t2, x2] = way[i];
    out.push({ t, lat, lon: Number((139 + (x1 + ((x2 - x1) * (t - t1)) / (t2 - t1)) * lonM).toFixed(9)) });
  }
  return out;
}
async function record(u, pts) {
  const id = randomUUID();
  await json(await api('POST', '/api/sessions', u, {
    id, kind: 'practice', boatNo: '1', crew: [{ role: 'helm', userId: u.user.id, name: 'x' }], startedMs: pts[0].t, device: { platform: 'ios', osVersion: '27.0', app: '1.0.0' },
  }));
  const csv = ['time,latitude,longitude,speed,horizontalaccuracy', ...pts.map((p) => `${p.t},${p.lat},${p.lon},${p.speed ?? 3},4`)].join('\n') + '\n';
  await json(await api('PUT', `/api/sessions/${id}/chunks/0`, u, csv, { 'x-chunk-sha256': sha(csv) }));
  await json(await api('POST', `/api/sessions/${id}/finalize`, u, { endedMs: pts[pts.length - 1].t, chunkCount: 1 }));
  return id;
}
const attach = async (u, raceId, sessionId) => json(await api('PATCH', `/api/races/${raceId}/entries/me`, u, { sessionId }));
const rounds = async (u, raceId) => json(await api('GET', `/api/races/${raceId}/rounds`, u));
const putRounds = (u, raceId, list) => api('PUT', `/api/races/${raceId}/rounds`, u, { rounds: list });
const lines = (u, raceId, list) => api('POST', `/api/races/${raceId}/rounds/lines`, u, { rounds: list });
const near = (a, b, tol = 2000) => assert.ok(a != null && Math.abs(a - b) <= tol, `${a} ≈ ${b}`);
const byId = (round, id) => round.results.find((r) => r.entryId === id);

// 艇の動き(どれも線 x=0)。
// A: 風上へ 500 m → 戻って 30 分 10 秒に線を通る。
const wayA = [[RS, -20], [RS + 5 * MIN, 500], [RS + 30 * MIN, 100], [RS + 30 * MIN + 20 * SEC, -100], [RS + 41 * MIN, -100]];
// B: 20 分にも一度線を通る(コースが線をまたぐ)。ゴールは 31 分。
const wayB = [[RS, -20], [RS + 5 * MIN, 500], [RS + 19 * MIN, 100], [RS + 21 * MIN, -100], [RS + 25 * MIN, 400],
  [RS + 30 * MIN + 40 * SEC, 100], [RS + 31 * MIN + 20 * SEC, -100], [RS + 41 * MIN, -100]];
// C: 線から 300 m 以上離れないまま、33 分に線を通る。
const wayC = [[RS, -20], [RS + 5 * MIN, 150], [RS + 32 * MIN, 100], [RS + 34 * MIN, -100], [RS + 41 * MIN, -100]];

async function setup(ways = [wayA, wayB, wayC]) {
  state.now = RS + 8 * HOUR;
  const users = ways.map(() => mkU());
  const race = await mkRace(users[0]);
  const ids = [];
  for (const [i, u] of users.entries()) {
    ids.push((await join(u, race.id)).id);
    await attach(u, race.id, await record(u, points(ways[i], 35 + i * 5 * M)));
  }
  return { users, a: users[0], race, ids };
}
const R = { startsAt: RS, goalAt: RS + 40 * MIN, finishLine: lineAt(0) };
const FIRST = RS + 30 * MIN;

test('1 着ゴールが無ければ今までどおり。あれば、その少し前から終了までに線を通った時刻で、300 m の条件は付けない', { skip }, async () => {
  const { a, race, ids: [A, B, C] } = await setup();
  const before1 = (await json(await putRounds(a, race.id, [R]))).rounds[0];
  assert.equal(before1.firstFinishAt, null);
  near(byId(before1, A).finishedMs, FIRST + 10 * SEC);
  near(byId(before1, B).finishedMs, RS + 20 * MIN, 60 * SEC); // コースの途中の通過がゴールになってしまう
  assert.equal(byId(before1, C).finishedMs, null); // 300 m 離れていないので数えない
  assert.equal(byId(before1, C).code, 'DNF');

  const after1 = (await json(await putRounds(a, race.id, [{ ...R, id: before1.id, firstFinishAt: FIRST }]))).rounds[0];
  assert.equal(after1.firstFinishAt, FIRST);
  near(byId(after1, A).finishedMs, FIRST + 10 * SEC);
  near(byId(after1, B).finishedMs, RS + 31 * MIN, 60 * SEC);
  near(byId(after1, C).finishedMs, RS + 33 * MIN, 60 * SEC);
  assert.deepEqual(after1.results.map((r) => [r.entryId, r.rank]), [[A, 1], [B, 2], [C, 3]]);
});

test('押すのが 10 秒まで遅れても 1 着は数える。10 秒より前の通過は数えない', { skip }, async () => {
  const { a, race, ids: [A] } = await setup([wayA]);
  const crossed = FIRST + 10 * SEC; // A が線を通る時刻
  const r1 = (await json(await putRounds(a, race.id, [{ ...R, firstFinishAt: crossed + 8 * SEC }]))).rounds[0];
  near(byId(r1, A).finishedMs, crossed);
  const r2 = (await json(await putRounds(a, race.id, [{ ...R, id: r1.id, firstFinishAt: crossed + 15 * SEC }]))).rounds[0];
  assert.equal(byId(r2, A).finishedMs, null);
});

test('firstFinishAt は送らなければ残り、null で消える。時間の外は 422', { skip }, async () => {
  const { a, race } = await setup([wayA]);
  const [r] = (await json(await putRounds(a, race.id, [{ ...R, firstFinishAt: FIRST }]))).rounds;
  assert.equal((await json(await putRounds(a, race.id, [{ ...R, id: r.id }]))).rounds[0].firstFinishAt, FIRST);
  // 時間を縮めて、1 着ゴールが外になったら残さない
  assert.equal((await json(await putRounds(a, race.id, [{ ...R, id: r.id, goalAt: FIRST - MIN }]))).rounds[0].firstFinishAt, null);
  await json(await putRounds(a, race.id, [{ ...R, id: r.id, firstFinishAt: FIRST }]));
  assert.equal((await json(await putRounds(a, race.id, [{ ...R, id: r.id, firstFinishAt: null }]))).rounds[0].firstFinishAt, null);
  for (const t of [RS, RS + 41 * MIN, 'x', 1.5]) {
    assert.equal((await putRounds(a, race.id, [{ ...R, id: r.id, firstFinishAt: t }])).status, 422, String(t));
  }
  // 区切っていない 1 本だけのレースの形にも入る
  const solo = await setup([wayA]);
  await json(await api('PUT', `/api/races/${solo.race.id}/entries/${solo.ids[0]}/finish`, solo.a, { finishedMs: RS + 10 * MIN }));
  assert.equal((await rounds(solo.a, solo.race.id)).rounds[0].firstFinishAt, null);
});

test('区切りと一緒に送る記号は、そのレースの艇の分だけ保存する(ほかのレースの参加・知らない ID は捨てる)', { skip }, async () => {
  const other = await setup([wayA]);
  const { a, race, ids: [A] } = await setup([wayA]);
  const codes = { [A]: 'UFD', [other.ids[0]]: 'DNS', zzz: 'DSQ' };
  const stored = () => h.db.prepare(`SELECT x.entry_id AS id, x.code AS code FROM race_round_results x
    JOIN race_rounds r ON r.id = x.round_id WHERE r.race_id = ?`).all(race.id).map((r) => [r.id, r.code]);
  // 新しい区切り
  const [r] = (await json(await putRounds(a, race.id, [{ ...R, codes }]))).rounds;
  assert.deepEqual(stored(), [[A, 'UFD']]);
  // 今ある区切りの入れ替え
  await json(await putRounds(a, race.id, [{ ...R, id: r.id, codes }]));
  assert.deepEqual(stored(), [[A, 'UFD']]);
});

test('区切りと一緒に送る記号: そのレースの記号は送った内容になる。送らなければ前のまま。手入力の時刻は残る', { skip }, async () => {
  const { a, race, ids: [A, B, C] } = await setup();
  const [r] = (await json(await putRounds(a, race.id, [{ ...R, firstFinishAt: FIRST, codes: { [A]: 'UFD', [B]: 'BFD', zzz: 'DSQ' } }]))).rounds;
  assert.deepEqual(r.results.map((x) => [x.entryId, x.points, x.code, x.codeSource]),
    [[C, 1, null, null], [A, 4, 'UFD', 'manual'], [B, 4, 'BFD', 'manual']]);
  const put = (rid, eid, body) => api('PUT', `/api/races/${race.id}/rounds/${rid}/results/${eid}`, a, body);
  await json(await put(r.id, C, { finishedMs: RS + 12 * MIN }));
  // codes を送らない
  const kept = (await json(await putRounds(a, race.id, [{ ...R, id: r.id }]))).rounds[0];
  assert.deepEqual(kept.results.map((x) => x.code), [null, 'UFD', 'BFD']);
  // codes を送る: 内容がそのとおりになる(送らなかった艇の記号は消える)
  const next = (await json(await putRounds(a, race.id, [{ ...R, id: r.id, codes: { [B]: 'DNS' } }]))).rounds[0];
  assert.deepEqual(next.results.map((x) => [x.entryId, x.code]), [[C, null], [A, null], [B, 'DNS']]);
  assert.equal(byId(next, C).finishedMs, RS + 12 * MIN);
  const cleared = (await json(await putRounds(a, race.id, [{ ...R, id: r.id, codes: {} }]))).rounds[0];
  assert.deepEqual(cleared.results.map((x) => x.code), [null, null, null]);
  // 1 艇ずつの操作でも UFD・BFD を付けられる
  const one = await json(await put(r.id, A, { code: 'BFD' }));
  assert.equal(byId(one.rounds[0], A).code, 'BFD');
});

test('線の下書き: 保存せずに、艇の位置と向きから線を返す。作成者と運営だけ', { skip }, async () => {
  const { users: [a, b], race } = await setup();
  assert.equal((await lines(b, race.id, [{ startsAt: RS, firstFinishAt: FIRST + 10 * SEC, goalAt: R.goalAt }])).status, 403);
  h.races.addCommittee(race.id, b.user.id, 'manual', state.now);
  const res = await json(await lines(b, race.id, [{ startsAt: RS, firstFinishAt: FIRST + 10 * SEC, goalAt: R.goalAt }, { startsAt: RS, goalAt: R.goalAt }]));
  assert.equal(res.lines.length, 2);
  const [line] = res.lines;
  assert.deepEqual(Object.keys(line).sort(), ['finishLine', 'startLine', 'windDeg']);
  // 先頭艇は西へ向かっているので、線は南北(経度が同じ)で、その艇の位置(x ≈ 0)にある
  const [[lat1, lon1], [lat2, lon2]] = line.finishLine;
  assert.ok(Math.abs(lon1 - lon2) < 2 * lonM, `${lon1} ${lon2}`);
  assert.ok(Math.abs(lon1 - 139) < 30 * lonM, String(lon1));
  assert.ok(Math.abs(lat1 - lat2) >= 49 * M);
  // 風向を使う線(スタートと、1 着ゴール無しのゴール)は、風向を推定できたときだけ出る
  assert.equal(line.startLine === null, line.windDeg === null);
  assert.equal(res.lines[1].finishLine === null, res.lines[1].windDeg === null);
  assert.deepEqual((await rounds(a, race.id)).rounds.map((x) => x.id).filter((id) => id !== 'single'), [], '何も保存しない');
});

test('線の下書き: 風向を推定できる航跡では、スタートラインは風向と直角', { skip }, async () => {
  state.now = RS + 8 * HOUR;
  const u = mkU();
  const race = await mkRace(u, { finishLine: null });
  await join(u, race.id);
  const pts = [];
  let [x, y] = [0, 0];
  for (let s = 0; s <= 24 * 60; s += 1) { // 北へのタックを 2 分ずつ(風は北から)
    const leg = Math.floor(s / 120);
    const v = s % 120 < 5 && leg > 0 ? 1.2 : 3;
    x += (leg % 2 ? -1 : 1) * v * Math.SQRT1_2; y += v * Math.SQRT1_2;
    pts.push({ t: RS + s * 1000, speed: v, lat: Number((35 + y * M).toFixed(8)), lon: Number((139 + x * lonM).toFixed(8)) });
  }
  await attach(u, race.id, await record(u, pts));
  const [line] = (await json(await lines(u, race.id, [{ startsAt: RS + 1000, goalAt: RS + 24 * MIN }]))).lines;
  assert.ok(Math.min(line.windDeg, 360 - line.windDeg) <= 10, String(line.windDeg));
  const [[lat1, lon1], [lat2, lon2]] = line.startLine;
  const dx = (lon2 - lon1) / lonM; const dy = (lat2 - lat1) / M;
  assert.ok(Math.abs(dy) / Math.hypot(dx, dy) <= 0.2, `${dx} ${dy}`); // ほぼ東西
});

test('線の下書き: 時間の外・形の違いは 422。参加が無くても同じ形で返す', { skip }, async () => {
  state.now = RS + 8 * HOUR;
  const u = mkU();
  const race = await mkRace(u);
  for (const list of [null, [{ startsAt: RS }], [{ startsAt: RS + MIN, goalAt: RS }], [{ startsAt: RS - 2 * HOUR, goalAt: RS }],
    [{ startsAt: RS, goalAt: RS + MIN, firstFinishAt: RS + 2 * MIN }]]) {
    assert.equal((await lines(u, race.id, list)).status, 422, JSON.stringify(list));
  }
  assert.equal((await lines(u, race.id, Array.from({ length: 21 }, () => ({ startsAt: RS, goalAt: RS + MIN })))).status, 422);
  assert.deepEqual((await json(await lines(u, race.id, [{ startsAt: RS, goalAt: RS + MIN }]))).lines, [{ windDeg: null, startLine: null, finishLine: null }]);
  assert.deepEqual((await json(await lines(u, race.id, []))).lines, []);
});

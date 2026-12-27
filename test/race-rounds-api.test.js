// test/race-rounds-api.test.js — 1 日の複数レース(019)の API: 区切り・線・着順・総合・カットレース・録り直した記録・区切る機能より前のレース。合成データのみ。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { startApi, skip, T0 } from './helpers/apiHarness.js';
import { issueAuthToken } from '../server/accountAuth.js';

const RS = T0 + 3600_000;
const MIN = 60_000;
const HOUR = 3600_000;
const state = { now: RS + 8 * HOUR };
let h;
before(async () => { if (!skip) h = await startApi({ authOptions: { now: () => state.now } }); });
after(async () => { if (h) await h.close(); });

let useq = 0;
const mkU = () => {
  useq += 1;
  const u = h.accounts.createUser({ email: `round${useq}@example.test`, name: `選手${useq}`, passwordHash: 'x', now: T0 });
  h.accounts.markEmailVerified(u.id, T0);
  return { user: u, tok: issueAuthToken(h.accounts, u.id, T0).token };
};
const api = (method, p, u, body, headers) => h.call(method, p, u?.tok, body, headers);
const json = async (r, status = 200) => { assert.equal(r.status, status, `status ${r.status} ${await r.clone().text()}`); return r.json(); };
const mkRace = async (u, over = {}) => json(await api('POST', '/api/races', u, { name: '合成の大会', startsAt: RS, visibility: 'public', ...over }), 201);
const join = async (u, raceId) => { state.now += 1; return json(await api('POST', `/api/races/${raceId}/entries`, u, { boatNo: '1' }), 201); };
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

// 南北の線(経度 lon)を、西から東へ通る。レースごとに「線の西 20 m から東へ 500 m 行って戻り、finish の時刻に線を通って西へ 50 m」と動く航跡。
const M = 1 / 111_320; // 緯度 1 度 = 約 111.32 km
const lonM = M / Math.cos((35 * Math.PI) / 180);
const lineAt = (x) => [[35 - 200 * M, 139 + x * lonM], [35 + 200 * M, 139 + x * lonM]];
const legs = (start, finish, x = 0) => [[start, x - 20], [start + 5 * MIN, x + 500], [finish - 10_000, x + 50], [finish + 10_000, x - 50]];
// [[t, x(m)]] を 10 秒おきの点にする。
function points(way) {
  const out = [];
  for (let t = way[0][0]; t <= way[way.length - 1][0]; t += 10_000) {
    const i = Math.max(1, way.findIndex(([b]) => b >= t));
    const [t1, x1] = way[i - 1]; const [t2, x2] = way[i];
    out.push({ t, lat: 35, lon: Number((139 + (x1 + ((x2 - x1) * (t - t1)) / (t2 - t1)) * lonM).toFixed(9)) });
  }
  return out;
}
async function record(u, pts, { finalize = true } = {}) {
  const id = randomUUID();
  await json(await api('POST', '/api/sessions', u, {
    id, kind: 'practice', boatNo: '1', crew: [{ role: 'helm', userId: u.user.id, name: 'x' }], startedMs: pts[0].t, device: { platform: 'ios', osVersion: '27.0', app: '1.0.0' },
  }));
  const fin = async () => {
    const csv = ['time,latitude,longitude,speed,horizontalaccuracy', ...pts.map((p) => `${p.t},${p.lat},${p.lon},${p.speed ?? 3},4`)].join('\n') + '\n';
    await json(await api('PUT', `/api/sessions/${id}/chunks/0`, u, csv, { 'x-chunk-sha256': sha(csv) }));
    await json(await api('POST', `/api/sessions/${id}/finalize`, u, { endedMs: pts[pts.length - 1].t, chunkCount: 1 }));
  };
  if (finalize) await fin();
  return { id, fin };
}
const attach = async (u, raceId, sessionId) => json(await api('PATCH', `/api/races/${raceId}/entries/me`, u, { sessionId }));
const rounds = async (u, raceId) => json(await api('GET', `/api/races/${raceId}/rounds`, u));
const putRounds = (u, raceId, list) => api('PUT', `/api/races/${raceId}/rounds`, u, { rounds: list });
const near = (a, b) => assert.ok(Math.abs(a - b) <= 200, `${a} ≈ ${b}`);

// 1 レース目は 0〜40 分(線は x=0)、2 レース目は 60〜100 分(線は x=1000)。
const R1 = { startsAt: RS, goalAt: RS + 40 * MIN, startLine: lineAt(0), finishLine: lineAt(0) };
const R2 = { startsAt: RS + 60 * MIN, goalAt: RS + 100 * MIN, startLine: null, finishLine: lineAt(1000) };
const dayTrack = (f1, f2) => points([...legs(RS, RS + f1 * MIN), ...legs(RS + 60 * MIN, RS + f2 * MIN, 1000), [RS + 110 * MIN, 1000]]);

async function setup() {
  state.now = RS + 8 * HOUR;
  const [a, b, c] = [mkU(), mkU(), mkU()];
  const race = await mkRace(a);
  const es = [];
  for (const u of [a, b, c]) es.push(await join(u, race.id));
  await attach(a, race.id, (await record(a, dayTrack(30, 95))).id); // 1 着・2 着
  await attach(b, race.id, (await record(b, dayTrack(35, 90))).id); // 2 着・1 着
  await attach(c, race.id, (await record(c, dayTrack(45, 98))).id); // 1 レース目はゴールの時刻より後
  return { a, b, c, race, ids: es.map((e) => e.id) };
}

test('区切ると、1 日の記録からレースごとの着順と総合が出る。線はレースごとに違ってよい', { skip }, async () => {
  const { a, b, race, ids: [A, B, C] } = await setup();
  assert.deepEqual(await rounds(b, race.id), { discards: 0, rounds: [], standings: [] });
  const r = await json(await putRounds(a, race.id, [R1, R2]));
  assert.deepEqual(r.rounds.map((x) => [x.number, x.startsAt, x.goalAt, x.startLine, x.finishLine]), [
    [1, R1.startsAt, R1.goalAt, R1.startLine, R1.finishLine], [2, R2.startsAt, R2.goalAt, null, R2.finishLine]]);
  assert.deepEqual(r.rounds[0].results.map((x) => [x.entryId, x.rank, x.points, x.code]), [[A, 1, 1, null], [B, 2, 2, null], [C, null, 4, 'DNF']]);
  assert.deepEqual(r.rounds[1].results.map((x) => [x.entryId, x.rank]), [[B, 1], [A, 2], [C, 3]]);
  near(r.rounds[0].results[0].finishedMs, RS + 30 * MIN);
  near(r.rounds[1].results[0].finishedMs, RS + 90 * MIN);
  assert.deepEqual(r.standings.map((x) => [x.entryId, x.rank, x.total]), [[B, 1, 3], [A, 2, 3], [C, 3, 7]]); // 同点は最後のレースの良い艇
  assert.deepEqual(await rounds(b, race.id), r);
});

test('カットレース・記号・手入力の時刻。編集できるのは作成者だけで、区切り直しても記号は残る', { skip }, async () => {
  const { a, b, race, ids: [A, B, C] } = await setup();
  const r = await json(await putRounds(a, race.id, [R1, R2]));
  const [r1, r2] = r.rounds.map((x) => x.id);
  const put = (u, rid, eid, body) => api('PUT', `/api/races/${race.id}/rounds/${rid}/results/${eid}`, u, body);
  assert.equal((await putRounds(b, race.id, [])).status, 403);
  assert.equal((await put(b, r1, A, { code: 'DSQ' })).status, 403);
  assert.equal((await api('PUT', `/api/races/${race.id}/discards`, b, { discards: 1 })).status, 403);

  const cut = await json(await api('PUT', `/api/races/${race.id}/discards`, a, { discards: 1 }));
  assert.equal(cut.discards, 1);
  assert.deepEqual(cut.standings.map((x) => [x.entryId, x.total]), [[B, 1], [A, 1], [C, 3]]);
  assert.equal((await api('PUT', `/api/races/${race.id}/discards`, a, { discards: 2 })).status, 422);

  const ocs = await json(await put(a, r1, A, { code: 'OCS' }));
  assert.deepEqual(ocs.rounds[0].results.map((x) => [x.entryId, x.points, x.code, x.codeSource]), [[B, 1, null, null], [C, 4, 'DNF', 'auto'], [A, 4, 'OCS', 'manual']]);
  // 時間を変えて区切り直しても、同じ id なら記号が残る。id を送らなければ新しい区切り
  const again = await json(await putRounds(a, race.id, [{ ...R1, id: r1, goalAt: RS + 46 * MIN }, { ...R2, id: r2 }]));
  assert.equal(again.rounds[0].id, r1);
  assert.deepEqual(again.rounds[0].results.map((x) => [x.entryId, x.code]), [[B, null], [C, null], [A, 'OCS']]);
  const back = await json(await put(a, r1, A, { code: null }));
  assert.deepEqual(back.rounds[0].results.map((x) => x.entryId), [A, B, C]);

  const man = await json(await put(a, r1, C, { finishedMs: RS + 10 * MIN }));
  assert.deepEqual([man.rounds[0].results[0].entryId, man.rounds[0].results[0].finishSource], [C, 'manual']);
  const kept = await json(await putRounds(a, race.id, [{ ...R1, id: r1 }, { ...R2, id: r2 }])); // 手入力は計算し直しで消えない
  assert.equal(kept.rounds[0].results[0].finishedMs, RS + 10 * MIN);
  const auto = await json(await put(a, r1, C, { code: null })); // 航跡のとおりに戻す
  assert.equal(auto.rounds[0].results.at(-1).code, 'DNF');

  assert.equal((await put(a, r1, 'nope', { code: null })).status, 404);
  assert.equal((await put(a, 'nope', A, { code: null })).status, 404);
  assert.equal((await put(a, r1, A, { code: 'XXX' })).status, 422);
  assert.equal((await put(a, r1, A, { finishedMs: R1.goalAt + 1 })).status, 422);
  assert.equal((await putRounds(a, race.id, [R2, R1])).status, 422);
  assert.deepEqual((await json(await putRounds(a, race.id, []))).rounds, []);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM race_round_results WHERE round_id IN (?, ?)').get(r1, r2).n, 0);
});

test('途中で録り直した艇: 前の記録と新しい記録をつないで、どちらのレースも計算する。確定していない分は位置の点を使う', { skip }, async () => {
  const { a, b, race, ids: [A, B] } = await setup();
  await json(await putRounds(a, race.id, [R1, R2]));
  const all = dayTrack(30, 95);
  const cut = RS + 50 * MIN;
  const one = await record(a, all.filter((p) => p.t < cut), { finalize: false });
  await attach(a, race.id, null);
  let r = await rounds(a, race.id);
  assert.equal(r.rounds[0].results.find((x) => x.entryId === A).code, 'DNF'); // 記録を外した
  await attach(a, race.id, one.id);
  const two = await record(a, all.filter((p) => p.t >= cut), { finalize: false });
  // 1 本目を終える前に 2 本目を付けた(位置の点は、どちらの時間の分も送られている)
  h.db.prepare('UPDATE rec_sessions SET ended_ms = ? WHERE id = ?').run(cut - 10_000, one.id);
  await attach(a, race.id, two.id);
  h.races.insertLive(A, all.map((p) => ({ ...p, speed: 3 })));
  r = await json(await putRounds(a, race.id, r.rounds)); // 確定前でも、位置の点から出る
  assert.deepEqual(r.rounds.map((x) => x.results.find((y) => y.entryId === A).rank), [1, 2]);
  await two.fin(); // 2 本目が先に確定。1 本目はまだなので位置の点は残る
  assert.ok(h.races.countLive(A) > 0);
  assert.deepEqual((await rounds(a, race.id)).rounds.map((x) => x.results.find((y) => y.entryId === A).rank), [1, 2]);
  await one.fin();
  assert.equal(h.races.countLive(A), 0);
  r = await rounds(a, race.id);
  assert.deepEqual(r.rounds.map((x) => x.results.find((y) => y.entryId === A).rank), [1, 2]);
  const tr = await json(await api('GET', `/api/races/${race.id}/tracks`, b));
  const pts = tr.tracks.find((t) => t.entryId === A).points;
  assert.equal(pts.length, all.length);
  // 前の記録を消すと、その時間のレースだけ結果が消える
  assert.equal((await api('DELETE', `/api/sessions/${one.id}`, a)).status, 204);
  r = await rounds(a, race.id);
  assert.deepEqual(r.rounds.map((x) => x.results.find((y) => y.entryId === A).rank), [null, 2]);
  assert.equal(r.rounds[0].results[0].entryId, B);
});

test('GET /tracks の from・to: その時間だけを、間引く前の細かさで返す。不正は 422', { skip }, async () => {
  const { a, race, ids: [A] } = await setup();
  const get = (q) => api('GET', `/api/races/${race.id}/tracks${q}`, a);
  const pts = (await json(await get(`?from=${R1.startsAt}&to=${R1.goalAt}`))).tracks.find((t) => t.entryId === A).points;
  assert.equal(pts[0][0], R1.startsAt); assert.equal(pts.at(-1)[0], R1.goalAt); assert.equal(pts.length, 241);
  assert.equal((await get('?from=x')).status, 422); assert.equal((await get('?to=-1')).status, 422);
  // レースの時間の外へは広げられない
  const w = (await json(await get('?from=0&to=9999999999999'))).tracks[0].points;
  assert.ok(w[0][0] >= RS - 30 * MIN);
});

test('区切る機能より前のレースは、1 本だけのレースとして読める。直すと区切りとして保存され、手入力の時刻も残る', { skip }, async () => {
  const { a, b, race, ids: [A, B, C] } = await setup();
  const old = await mkRace(a, { finishLine: lineAt(0) });
  const [ea, eb, ec] = [await join(a, old.id), await join(b, old.id), await join(mkU(), old.id)];
  assert.deepEqual((await rounds(a, old.id)).rounds, []); // まだ誰もフィニッシュしていない
  await json(await api('PUT', `/api/races/${old.id}/entries/${ea.id}/finish`, a, { finishedMs: RS + 20 * MIN }));
  await json(await api('PUT', `/api/races/${old.id}/entries/${eb.id}/finish`, a, { finishedMs: RS + 10 * MIN }));
  const r = await rounds(b, old.id);
  assert.deepEqual([r.rounds.length, r.rounds[0].id, r.rounds[0].startsAt, r.rounds[0].goalAt], [1, 'single', RS, RS + 20 * MIN]);
  assert.deepEqual(r.standings.map((x) => [x.entryId, x.rank, x.total]), [[eb.id, 1, 1], [ea.id, 2, 2], [ec.id, 3, 4]]);
  const fixed = await json(await api('PUT', `/api/races/${old.id}/rounds/single/results/${eb.id}`, a, { code: 'DSQ' }));
  assert.match(fixed.rounds[0].id, /^rr_/);
  assert.deepEqual(fixed.standings.map((x) => [x.entryId, x.total]), [[ea.id, 1], [eb.id, 4], [ec.id, 4]]);
  assert.equal(fixed.rounds[0].results[0].finishedMs, RS + 20 * MIN);
  // 前からある結果の API は変わらない
  assert.equal((await json(await api('GET', `/api/races/${old.id}/results`, b))).results[0].entryId, eb.id);
  // 区切る画面から、前の 1 本を残して 2 本目を足す
  const old2 = await mkRace(a, { finishLine: lineAt(0) });
  const e2 = await join(a, old2.id);
  await json(await api('PUT', `/api/races/${old2.id}/entries/${e2.id}/finish`, a, { finishedMs: RS + 20 * MIN }));
  const added = await json(await putRounds(a, old2.id, [{ ...R1, id: 'single' }, R2]));
  assert.deepEqual(added.rounds.map((x) => x.results[0].finishedMs), [RS + 20 * MIN, null]);
  assert.ok(race && A && B && C);
});

test('レース・参加・退会で、区切りと結果の行も消える。読めないレースは 404', { skip }, async () => {
  const { a, b, c, race, ids: [, B, C] } = await setup();
  await json(await putRounds(a, race.id, [R1, R2]));
  const n = (sql, ...v) => Number(h.db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get(...v).n);
  assert.equal(n('race_round_results WHERE entry_id = ?', B), 2);
  assert.equal((await api('DELETE', `/api/races/${race.id}/entries/me`, b)).status, 204);
  assert.equal(n('race_round_results WHERE entry_id = ?', B), 0);
  const { eraseUserData } = await import('../server/db/eraseUserData.js');
  eraseUserData(h.db, { userId: c.user.id, now: state.now });
  assert.equal(n('race_round_results WHERE entry_id = ?', C), 0);
  assert.equal((await rounds(a, race.id)).standings.length, 1);
  assert.equal((await api('DELETE', `/api/races/${race.id}`, a)).status, 204);
  assert.equal(n('race_rounds WHERE race_id = ?', race.id), 0);
  assert.equal((await api('GET', `/api/races/${race.id}/rounds`, a)).status, 404);
  assert.equal((await api('GET', `/api/races/${race.id}/rounds`, null)).status, 401);
});

test('レースごとの風向の推定: タックを繰り返す航跡から出す。航跡が無ければ null', { skip }, async () => {
  // 北風の上り: 45 度と 315 度を 2 分ずつ、3 m/s。向きを変えるときに速さが落ちる。
  const u = mkU();
  const up = await mkRace(u, { finishLine: null });
  await join(u, up.id);
  assert.equal((await json(await putRounds(u, up.id, [R1]))).rounds[0].windDeg, null);
  const pts = [];
  let [x, y] = [0, 0];
  for (let s = 0; s <= 24 * 60; s += 1) {
    const leg = Math.floor(s / 120);
    const v = s % 120 < 5 && leg > 0 ? 1.2 : 3;
    x += (leg % 2 ? -1 : 1) * v * Math.SQRT1_2; y += v * Math.SQRT1_2;
    pts.push({ t: RS + s * 1000, speed: v, lat: Number((35 + y * M).toFixed(8)), lon: Number((139 + x * lonM).toFixed(8)) });
  }
  await attach(u, up.id, (await record(u, pts)).id);
  const r = await json(await putRounds(u, up.id, [{ startsAt: RS, goalAt: RS + 24 * MIN, finishLine: lineAt(0) }]));
  const d = r.rounds[0].windDeg;
  assert.ok(d !== null && Math.min(d, 360 - d) <= 10, `windDeg ${d}`);
});

test('ペナルティの数は、その時刻のレースに数える。時刻の無い手入力は 1 本目', { skip }, async () => {
  const { a, race, ids: [A] } = await setup();
  await json(await putRounds(a, race.id, [R1, R2]));
  const count = async () => (await rounds(a, race.id)).rounds.map((x) => x.results.find((y) => y.entryId === A).penaltyCount);
  const base = await count();
  const add = async (t) => json(await api('POST', `/api/races/${race.id}/penalties`, a, { entryId: A, kind: 'other', ...(t ? { t } : {}) }), 201);
  await add();
  assert.deepEqual(await count(), [base[0] + 1, base[1]]);
  await add(R2.startsAt + MIN);
  assert.deepEqual(await count(), [base[0] + 1, base[1] + 1]);
});

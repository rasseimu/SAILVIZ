// test/day-analysis-api.test.js — 練習日の風軸・タック/ジャイブ・VMG(アプリの地図用)。Web 版の画面と同じ値になることと、読める範囲。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, T0 } from './helpers/apiHarness.js';
import { analyzeDay } from '../server/domain/dayAnalysis.js';
import { applyWindAxisOverrides } from '../src/windaxisoverride.js';
import { windDirAt, circDiffDeg } from '../src/windaxis.js';
import { deserializeProject } from '../src/project.js';

const WIND = 40; // 合成データの風向(風が来る向き)
const LEG_S = 120;
// 風上へ 45 度でタックを繰り返す航跡。1 秒ごと。タックの前後 4 秒は減速する。
function beat({ t0 = T0, legs = 12, lat = 35.3, lon = 139.48, kt = 5, wind = WIND } = {}) {
  const pts = [];
  let y = lat; let x = lon;
  for (let i = 0; i < legs * LEG_S; i++) {
    const inLeg = i % LEG_S;
    const slow = i >= LEG_S - 4 && (inLeg < 4 || inLeg >= LEG_S - 4);
    const v = (kt / 1.943844) * (slow ? 0.4 : 1);
    const h = ((wind + (Math.floor(i / LEG_S) % 2 ? 45 : -45)) * Math.PI) / 180;
    pts.push({ t: t0 + i * 1000, lat: y, lon: x, speed: v, bearing: null, accuracy: 4 });
    y += (v * Math.cos(h)) / 111195; x += (v * Math.sin(h)) / (111195 * Math.cos((lat * Math.PI) / 180));
  }
  return pts;
}
const trackOf = (points, view = {}) => ({ name: '1', color: '#111', visible: true, ...view, points, tRange: { start: points[0].t, end: points.at(-1).t } });

test('analyzeDay: 風軸は Web 版と同じ関数の値そのまま。タックと VMG も返す', () => {
  const a = trackOf(beat()); const b = trackOf(beat({ kt: 4, lon: 139.49 }));
  const r = analyzeDay([{ sessionId: 'a', track: a, marks: [] }, { sessionId: 'b', track: b, marks: [] }]);
  const web = applyWindAxisOverrides(a, { marks: [], overrides: [] });
  assert.ok(web.length > 0);
  assert.deepEqual(r.boats[0].wind.map((w) => [w.tMs, w.windFromDeg]), web.map((w) => [w.tMs, w.windFromDeg]));
  for (const w of r.boats[0].wind) assert.ok(Math.abs(circDiffDeg(w.windFromDeg, WIND)) < 5, `${w.windFromDeg}`);
  const tacks = r.boats[0].maneuvers;
  assert.ok(tacks.length >= 9 && tacks.every((m) => m.kind === 'tack' && m.dropKt > 0), JSON.stringify(tacks));
  assert.equal(r.vmg.available, true);
  assert.ok(r.vmg.winners.length > 0 && r.vmg.winners.every((w) => w.sessionId === 'a'));
  assert.deepEqual(r.vmg.shares.map((s) => [s.sessionId, s.upwind, s.downwind]), [['a', 1, null], ['b', 0, null]]);
});

test('analyzeDay: 手動の風軸・誤検出の除外が効く。点の無い艇は空', () => {
  const pts = beat(); const end = pts.at(-1).t;
  const r = analyzeDay([
    { sessionId: 'a', track: trackOf(pts, { windAxisOverrides: [{ start: T0, end, manualDeg: 55 }], maneuverExclusions: [{ start: T0, end: T0 + 400_000 }] }), marks: [] },
    { sessionId: 'x', track: null, marks: undefined },
  ]);
  assert.deepEqual(r.boats[0].wind, [{ tMs: T0, windFromDeg: 55, manual: true }, { tMs: end, windFromDeg: 55, manual: true }]);
  assert.ok(r.boats[0].maneuvers.length > 0 && r.boats[0].maneuvers.every((m) => m.tMs > T0 + 400_000));
  assert.deepEqual(r.boats[1], { sessionId: 'x', wind: [], maneuvers: [] });
  assert.deepEqual(r.vmg, { available: false, winners: [], shares: [] });
});

const DATE = '2026-10-26';
const json = async (r, status = 200) => { assert.equal(r.status, status, await r.clone().text()); return r.json(); };
// 記録を作り、点列を合成の航跡に差し替える(短い記録では風軸が出ないため)。
const setup = async () => {
  const t = await startApi();
  const a = t.mkUser(); const b = t.mkUser(); const g = t.mkUser();
  const org = t.mkOrg(a, b);
  const hd = { 'x-sailviz-org': org.id };
  const put = (id, pts) => t.db.prepare('UPDATE tracks SET points = ?, t_range = ? WHERE session_id = ?')
    .run(JSON.stringify(pts), JSON.stringify({ start: pts[0].t, end: pts.at(-1).t }), id);
  const rec = async (u, extra, h, pts = beat()) => { const { s } = await t.recordFull(u, extra, h); put(s.id, pts); return s.id; };
  return { t, a, b, g, org, hd, rec, url: `/api/orgs/${org.id}/practice/${DATE}/analysis` };
};

test('組織の練習日: Web で開いた練習と同じ風軸。Web でマーク・手動補正を保存すると、次から反映する', { skip }, async () => {
  const { t, a, org, hd, rec, url } = await setup();
  try {
    const id = await rec(a, { visibility: 'org' }, hd);
    await rec(a, { visibility: 'org', role: 'safety', boatNo: '', crew: [] }, hd);
    const pd = t.db.prepare('SELECT practice_day_id AS p FROM rec_sessions WHERE id = ?').get(id).p;
    const first = await json(await t.call('GET', url, a.tok, undefined, hd));
    assert.deepEqual(first.boats.map((x) => x.sessionId), [id]); // 安全艇は出ない

    // Web 版が練習を開いて計算する値と同じ
    const webWind = () => {
      const p = deserializeProject({ version: 1, ...t.repo.readProject(pd) });
      const tr = p.tracks.find((x) => x.source.sessionId === id);
      return applyWindAxisOverrides(tr, { marks: p.marks, overrides: tr.windAxisOverrides }).map((w) => [w.tMs, w.windFromDeg]);
    };
    const pairs = (r) => r.boats[0].wind.map((w) => [w.tMs, w.windFromDeg]);
    assert.ok(first.boats[0].wind.length > 0);
    assert.deepEqual(pairs(first), webWind());

    // Web で、最初の数回のタックの所にマークを置き、後半の風軸を手で決めて保存する
    const proj = { version: 1, ...t.repo.readProject(pd) };
    const tr = proj.tracks.find((x) => x.source.sessionId === id);
    const p2 = tr.points[LEG_S * 2];
    proj.marks = [{ id: 'm1', lat: p2.lat, lon: p2.lon }];
    tr.windAxisOverrides = [{ start: T0 + 900_000, end: T0 + 1_200_000, manualDeg: 77 }];
    t.repo.writeProject(pd, proj);
    const second = await json(await t.call('GET', url, a.tok, undefined, hd));
    assert.notDeepEqual(pairs(second), pairs(first));
    assert.deepEqual(pairs(second), webWind());
    assert.equal(windDirAt(second.boats[0].wind, T0 + 1_000_000), 77);
  } finally { await t.close(); }
});

test('組織の練習日: ほかの人の非公開の記録は出ない。部員でなければ 404、未ログインは 401', { skip }, async () => {
  const { t, a, b, g, hd, rec, url } = await setup();
  try {
    const pub = await rec(a, { visibility: 'org' }, hd);
    await rec(a, { visibility: 'private' }, hd);
    const ids = async (u) => (await json(await t.call('GET', url, u.tok, undefined, hd))).boats.map((x) => x.sessionId);
    assert.equal((await ids(a)).length, 2);
    assert.deepEqual(await ids(b), [pub]);
    assert.equal((await ids(a)).length, 2); // 覚えた結果が、見える範囲の違う人に混ざらない
    assert.equal((await t.call('GET', url, g.tok)).status, 404);
    assert.equal((await t.call('GET', url)).status, 401);
  } finally { await t.close(); }
});

test('個人の練習日: 持ち主だけ。PATCH はできない', { skip }, async () => {
  const { t, a, g, rec } = await setup();
  try {
    const id = await rec(g, { visibility: 'private' }, {});
    const pd = t.db.prepare('SELECT practice_day_id AS p FROM rec_sessions WHERE id = ?').get(id).p;
    const r = await json(await t.call('GET', `/api/practice-days/${pd}/analysis`, g.tok));
    assert.deepEqual(r.boats.map((x) => x.sessionId), [id]);
    assert.ok(r.boats[0].maneuvers.length > 0);
    assert.equal((await t.call('GET', `/api/practice-days/${pd}/analysis`, a.tok)).status, 404);
    assert.equal((await t.call('PATCH', `/api/practice-days/${pd}/analysis`, g.tok, { webState: {} })).status, 404);
  } finally { await t.close(); }
});

test('共有された練習: 開いた人が読める。with は自分の記録だけ足す', { skip }, async () => {
  const { t, a, b, g, hd, rec } = await setup();
  try {
    const id = await rec(a, { visibility: 'org' }, hd);
    const hidden = await rec(b, { visibility: 'private' }, hd);
    const mine = await rec(g, { visibility: 'private' }, {}, beat({ kt: 4, lon: 139.49 }));
    const pd = t.db.prepare('SELECT practice_day_id AS p FROM rec_sessions WHERE id = ?').get(id).p;
    const share = await json(await t.call('POST', '/api/shares', a.tok, { practiceDayId: pd, permission: 'view' }, hd), 201);
    const before = await t.call('GET', '/api/shared-practice/nothing/analysis', g.tok);
    assert.equal(before.status, 404);
    const { shareId } = await json(await t.call('POST', '/api/shares/open', g.tok, { token: share.token }));
    const ids = async (q) => (await json(await t.call('GET', `/api/shared-practice/${shareId}/analysis${q}`, g.tok))).boats.map((x) => x.sessionId);
    assert.deepEqual(await ids(''), [id]);
    assert.deepEqual(await ids(`?with=${mine},${hidden},${id},nothing`), [id, mine]);
    assert.equal((await t.call('GET', `/api/shared-practice/${shareId}/analysis`, b.tok)).status, 404);
  } finally { await t.close(); }
});

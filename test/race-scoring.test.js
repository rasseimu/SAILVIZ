// test/race-scoring.test.js — 1 日の複数レース(019)の区切りの検証・着順・総合ポイント(server/domain/raceScoring.js)。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateRounds, validateDiscards, validateRoundResult, scoreRound, standings, ROUNDS_MAX } from '../server/domain/raceScoring.js';

const LINE = [[35, 139], [35.001, 139]];
const race = { startsAt: 10_000_000, endedAt: null };
const S = race.startsAt;
const boats = (n) => Array.from({ length: n }, (_, i) => ({ entryId: `e${i + 1}`, joinedAt: i }));
const round = { startsAt: 0, goalAt: 1000 };
const score = (n, res) => scoreRound(round, boats(n), (id) => res[id] ?? null);
const pts = (rows) => Object.fromEntries(rows.map((r) => [r.entryId, r.points]));

test('validateRounds: 早い順で重ならない区切りだけ。スタートラインは省略できる', () => {
  const r = (a, b, over = {}) => ({ startsAt: S + a, goalAt: S + b, finishLine: LINE, ...over });
  const ok = validateRounds({ rounds: [r(0, 100), r(100, 200, { id: 'x', startLine: LINE })] }, race);
  assert.deepEqual(ok.value, [
    { id: null, startsAt: S, goalAt: S + 100, startLine: null, finishLine: LINE },
    { id: 'x', startsAt: S + 100, goalAt: S + 200, startLine: LINE, finishLine: LINE },
  ]);
  assert.deepEqual(validateRounds({ rounds: [] }, race).value, []);
  const ng = [null, {}, { rounds: 'x' }, { rounds: [null] }, { rounds: [r(100, 100)] }, { rounds: [r(200, 100)] }, { rounds: [r(0, 100), r(99, 200)] },
    { rounds: [r(200, 300), r(0, 100)] }, { rounds: [r(0, 100, { finishLine: null })] }, { rounds: [r(0, 100, { startLine: [[1, 2], [1, 2]] })] },
    { rounds: [r(0.5, 100)] }, { rounds: [r(-3600_000, 100)] }, { rounds: [r(0, 13 * 3600_000)] }, { rounds: [r(0, 1, { id: 'a' }), r(1, 2, { id: 'a' })] },
    { rounds: Array.from({ length: ROUNDS_MAX + 1 }, (_, i) => r(i, i + 1)) }];
  for (const b of ng) assert.equal(validateRounds(b, race).ok, false, JSON.stringify(b)?.slice(0, 80));
});

test('validateDiscards・validateRoundResult', () => {
  for (const d of [0, 1]) assert.deepEqual(validateDiscards({ discards: d }).value, { discards: d });
  for (const b of [null, {}, { discards: 2 }, { discards: -1 }, { discards: '1' }, { discards: 0.5 }]) assert.equal(validateDiscards(b).ok, false);
  assert.deepEqual(validateRoundResult({ code: 'OCS' }, round).value, { code: 'OCS' });
  assert.deepEqual(validateRoundResult({ code: null }, round).value, { code: null });
  assert.deepEqual(validateRoundResult({ finishedMs: 1000 }, round).value, { finishedMs: 1000 });
  for (const b of [null, {}, { code: 'XXX' }, { code: 'DNF', finishedMs: 5 }, { finishedMs: 0 }, { finishedMs: 1001 }, { finishedMs: null }, { finishedMs: 1.5 }]) {
    assert.equal(validateRoundResult(b, round).ok, false, JSON.stringify(b));
  }
});

test('scoreRound: 1 着 1 点。線を通っていない艇は自動の DNF、記号の艇は参加艇数 + 1 点で、後ろの艇は繰り上がる', () => {
  const rows = score(5, {
    e1: { finishedMs: 500, finishSource: 'auto' }, e2: { finishedMs: 300, finishSource: 'auto' }, e3: { finishedMs: 400, finishSource: 'auto', code: 'DSQ' },
    e4: { finishedMs: 1001, finishSource: 'auto' }, // ゴールの時刻より後 = DNF
  });
  assert.deepEqual(rows.map((r) => [r.entryId, r.rank, r.points, r.code, r.codeSource, r.gapMs]), [
    ['e2', 1, 1, null, null, 0], ['e1', 2, 2, null, null, 200], ['e4', null, 6, 'DNF', 'auto', null], ['e5', null, 6, 'DNF', 'auto', null], ['e3', null, 6, 'DSQ', 'manual', null],
  ]);
  assert.equal(rows[1].elapsedMs, 500);
  assert.equal('joinedAt' in rows[0], false);
});

test('scoreRound: 同着は同順位で、分け合う順位の平均の点', () => {
  const f = (ms) => ({ finishedMs: ms, finishSource: 'manual' });
  const rows = score(4, { e1: f(10), e2: f(20), e3: f(20), e4: f(30) });
  assert.deepEqual(rows.map((r) => [r.entryId, r.rank, r.points]), [['e1', 1, 1], ['e2', 2, 2.5], ['e3', 2, 2.5], ['e4', 4, 4]]);
});

// order は着順の艇番号。
const byOrder = (n, order) => score(n, Object.fromEntries(order.map((b, i) => [`e${b}`, { finishedMs: i + 1, finishSource: 'auto' }])));

test('standings: 合計の小さい順。カットレースはいちばん悪い 1 レース(同じ点なら早い方)を除く。1 レースだけなら除かない', () => {
  const s = [byOrder(3, [1, 2, 3]), byOrder(3, [1, 2, 3]), byOrder(3, [2, 3])]; // e1 は 3 レース目 DNF(4 点)
  const none = standings(s, boats(3), 0);
  assert.deepEqual(none.map((r) => [r.entryId, r.rank, r.total]), [['e2', 1, 5], ['e1', 2, 6], ['e3', 3, 8]]);
  const cut = standings(s, boats(3), 1);
  assert.deepEqual(cut.map((r) => [r.entryId, r.rank, r.total]), [['e1', 1, 2], ['e2', 2, 3], ['e3', 3, 5]]);
  assert.deepEqual(cut[0].cells.map((c) => c.discarded), [false, false, true]);
  assert.deepEqual(cut[1].cells.map((c) => c.discarded), [true, false, false]); // 2・2・1 は早い方の 2 を除く
  assert.deepEqual(standings(s.slice(0, 1), boats(3), 1).map((r) => r.total), [1, 2, 3]);
  assert.deepEqual(standings([], boats(3), 1), []);
});

test('standings: 同点は良い順位の多い艇(A8.1)→ 最後のレースの良い艇(A8.2)→ それでも同じなら同順位', () => {
  // e1: 1・3、e2: 2・2(どちらも 4 点)。1 位のある e1 が上
  const a = standings([byOrder(3, [1, 2, 3]), byOrder(3, [3, 2, 1])], boats(3), 0);
  assert.equal(a.length, 3);
  assert.deepEqual(a.map((r) => [r.entryId, r.rank, r.total]), [['e3', 1, 4], ['e1', 2, 4], ['e2', 3, 4]]); // e1・e3 は 1・3 の並びが同じで、最後のレースは e3 が 1 位
  // 全部同じ点(どちらも両方 DNF)は同順位
  const b = standings([byOrder(3, [1]), byOrder(3, [1])], boats(3), 0);
  assert.deepEqual(b.map((r) => r.rank), [1, 2, 2]);
  // A8.2 は除いたレースも使う: 残した点は 1・1 で同じ。最後のレースの良い e1 が上
  const c = standings([byOrder(2, [2, 1]), byOrder(2, [1, 2])], boats(2), 1);
  assert.deepEqual(c.map((r) => [r.entryId, r.total]), [['e1', 1], ['e2', 1]]);
  assert.deepEqual(pts(byOrder(2, [2, 1])), { e2: 1, e1: 2 });
});

// ---- 020: 1 着ゴールの時刻・記号の上書き・UFD と BFD ----

test('validateRounds: firstFinishAt と codes は任意。送ったキーだけを持つ(無いキーは前の値を残すため)', () => {
  const r = (over) => ({ startsAt: S, goalAt: S + 100, finishLine: LINE, ...over });
  const one = (over) => validateRounds({ rounds: [r(over)] }, race);
  assert.equal('firstFinishAt' in one({}).value[0], false);
  assert.equal('codes' in one({}).value[0], false);
  assert.equal(one({ firstFinishAt: S + 1 }).value[0].firstFinishAt, S + 1);
  assert.equal(one({ firstFinishAt: S + 100 }).value[0].firstFinishAt, S + 100);
  assert.equal(one({ firstFinishAt: null }).value[0].firstFinishAt, null);
  assert.deepEqual(one({ codes: { a: 'UFD', b: 'BFD', c: 'OCS', d: 'DNF', e: 'DNS', f: 'DSQ' } }).value[0].codes, { a: 'UFD', b: 'BFD', c: 'OCS', d: 'DNF', e: 'DNS', f: 'DSQ' });
  assert.deepEqual(one({ codes: {} }).value[0].codes, {});
  for (const over of [
    { firstFinishAt: S }, { firstFinishAt: S + 101 }, { firstFinishAt: 'x' }, { firstFinishAt: S + 0.5 },
    { codes: null }, { codes: [] }, { codes: 'DNF' }, { codes: { a: 'XXX' } }, { codes: { a: null } },
    { codes: { ['x'.repeat(201)]: 'DNF' } }, { codes: Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`e${i}`, 'DNF'])) },
  ]) assert.equal(one(over).ok, false, JSON.stringify(over).slice(0, 80));
});

test('scoreRound: UFD・BFD は参加艇数 + 1 点で、並びは OCS の次・DSQ の前', () => {
  const res = { e1: { code: 'DSQ' }, e2: { code: 'BFD' }, e3: { code: 'UFD' }, e4: { code: 'OCS' }, e5: { finishedMs: 10, finishSource: 'auto' } };
  const rows = score(5, res);
  assert.deepEqual(rows.map((r) => [r.entryId, r.code, r.points]), [['e5', null, 1], ['e4', 'OCS', 6], ['e3', 'UFD', 6], ['e2', 'BFD', 6], ['e1', 'DSQ', 6]]);
});

test('validateRoundResult: UFD・BFD も付けられる', () => {
  for (const code of ['UFD', 'BFD']) assert.deepEqual(validateRoundResult({ code }, round).value, { code });
});

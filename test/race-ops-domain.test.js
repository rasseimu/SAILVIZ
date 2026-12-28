// test/race-ops-domain.test.js — レース運営の状態(state)の形の検証と、運営でない人に見せる形(純関数)。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateOpsState, publicOpsState, OPS_STATE_MAX_BYTES, OPS_LOG_MAX } from '../server/domain/raceOps.js';

const ENTRIES = new Set(['re1', 're2']);
const full = () => ({
  v: 1, phase: 'running', n: 2, prep: 'U', startAt: 1000, dAt: 500, xUp: true, marked: ['re1'], barred: ['re2'],
  hold: '', ashore: false, topAt: 2000, raised: ['V', 'L'], config: { leadS: 300, dWaitMin: 0, limitMin: 0 },
  races: [{ n: 1, startsAt: 100, firstFinishAt: 150, goalAt: 200, prep: 'B', codes: { re1: 'BFD', re2: 'DNF' } }],
  log: [{ t: 900, text: 'D旗を揚げる', sound: '音1回' }, { t: 800, text: '海上から始める', sound: '' }],
});
const ok = (s, ids = ENTRIES) => { const v = validateOpsState(s, ids); assert.equal(v.ok, true, v.message); return v.value; };
const no = (s, ids = ENTRIES) => { const v = validateOpsState(s, ids); assert.equal(v.ok, false, JSON.stringify(v.value)); return v; };

test('正しい形はそのまま通り、同じ入力は同じ文字列になる', () => {
  const a = ok(full());
  assert.deepEqual(a, full());
  const shuffled = Object.fromEntries(Object.entries(full()).reverse());
  assert.equal(JSON.stringify(ok(shuffled)), JSON.stringify(a), '送った順に左右されない');
});

test('知らないキーは捨て、無いキーは初期値で補う', () => {
  const s = ok({ phase: 'shore', n: 1, extra: 1, marked: [] });
  assert.deepEqual(s, {
    v: 1, phase: 'shore', n: 1, prep: 'U', startAt: 0, dAt: 0, xUp: false, marked: [], barred: [], hold: '',
    ashore: false, topAt: null, raised: [], config: { leadS: 60, dWaitMin: 30, limitMin: 75 }, races: [], log: [],
  });
  const t = ok({ ...full(), config: { leadS: 60, dWaitMin: 30, limitMin: 75, evil: 1 }, log: [{ t: 1, text: 'a', sound: '', secret: 'x' }] });
  assert.deepEqual(t.config, { leadS: 60, dWaitMin: 30, limitMin: 75 });
  assert.deepEqual(t.log, [{ t: 1, text: 'a', sound: '' }]);
});

test('marked・barred・codes の entryId は、このレースの参加だけを残す', () => {
  const s = ok({ ...full(), marked: ['re1', 'nope', 're1'], barred: ['zzz'], races: [{ n: 1, startsAt: 1, goalAt: 2, firstFinishAt: null, prep: 'P', codes: { re2: 'OCS', ghost: 'DNF' } }] });
  assert.deepEqual(s.marked, ['re1']);
  assert.deepEqual(s.barred, []);
  assert.deepEqual(s.races[0].codes, { re2: 'OCS' });
});

test('型・範囲・列挙の違うものは通さない', () => {
  const bad = [
    null, [], 'x', { ...full(), phase: 'gr' }, { ...full(), phase: undefined }, { ...full(), n: 0 }, { ...full(), n: 100 }, { ...full(), n: 1.5 },
    { ...full(), v: 2 }, { ...full(), prep: 'X' }, { ...full(), startAt: -1 }, { ...full(), startAt: 'now' }, { ...full(), dAt: 1.5 },
    { ...full(), xUp: 1 }, { ...full(), marked: 're1' }, { ...full(), marked: [1] }, { ...full(), hold: 'Z' }, { ...full(), ashore: 'no' },
    { ...full(), topAt: 'x' }, { ...full(), raised: ['Z'] }, { ...full(), config: { leadS: -1 } }, { ...full(), config: 5 },
    { ...full(), races: {} }, { ...full(), races: [{ startsAt: 1 }] }, { ...full(), races: [{ n: 1, startsAt: 1, goalAt: 2, codes: { re1: 'XXX' } }] },
    { ...full(), log: [{ t: 'a', text: 'x' }] }, { ...full(), log: [{ t: 1 }] },
  ];
  for (const s of bad) no(s);
});

test('長さに上限がある', () => {
  no({ ...full(), log: [{ t: 1, text: 'あ'.repeat(101), sound: '' }] });
  no({ ...full(), log: [{ t: 1, text: 'a', sound: 'あ'.repeat(41) }] });
  no({ ...full(), marked: Array.from({ length: 1001 }, (_, i) => `e${i}`) });
  no({ ...full(), races: Array.from({ length: 21 }, (_, i) => ({ n: i + 1, startsAt: 1, goalAt: 2 })) });
  const many = ok({ ...full(), log: Array.from({ length: OPS_LOG_MAX + 50 }, (_, i) => ({ t: 10_000 - i, text: `${i}`, sound: '' })) });
  assert.equal(many.log.length, OPS_LOG_MAX);
  assert.equal(many.log[0].text, '0', '新しいもの(先頭)を残す');
});

test('64KB を超える state は too_large', () => {
  const v = validateOpsState({ ...full(), extra: 'x'.repeat(OPS_STATE_MAX_BYTES) }, ENTRIES);
  assert.equal(v.ok, false);
  assert.equal(v.tooLarge, true);
});

test('運営でない人には log・marked・barred・races の codes を出さない', () => {
  const p = publicOpsState(ok(full()));
  assert.equal('log' in p, false);
  assert.equal('marked' in p, false);
  assert.equal('barred' in p, false);
  assert.deepEqual(p.races, [{ n: 1, startsAt: 100, firstFinishAt: 150, goalAt: 200, prep: 'B' }]);
  assert.equal(p.phase, 'running');
  assert.equal(p.startAt, 1000);
  assert.deepEqual(p.raised, ['V', 'L']);
  assert.equal(publicOpsState(null), null);
});

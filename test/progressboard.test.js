// 練習進捗の画面に並べるデータ(src/progressboard.js)。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDays, filterDays, noteDates, dayLabel, KINDS } from '../src/progressboard.js';
import { COMMENT_ATTRIBUTES } from '../server/domain/comments.js';
import { summarize } from '../src/progressstore.js';

const roster = [{ id: 'u1', fullName: '旧 一', displayName: '部員A' }, { id: 'u2', fullName: '部員B' }];
const at = (ymd) => Date.parse(`${ymd}T10:00:00+09:00`);
const reply = (id, text) => ({ id, author: { userId: 'u2', name: '部員B' }, text, createdAt: 5, canDelete: false });
const goal = (userId, date, text, comments = []) => ({ id: `${userId}:${date}`, userId, date, text, shared: true, comments });
const item = (id, userIds, date, attributes = [], extra = {}) => ({ id, userIds, kind: 'note', date, text: id, attributes,
  author: { userId: userIds[0], name: 'x' }, createdAt: 1, canDelete: true, shared: true, comments: [], ...extra });
const none = summarize([], {});
const build = (board, old = none) => buildDays({ board: { me: 'u1', goals: [], items: [], ...board }, old, roster });

test('日付の新しい順、同じ日は名簿の順。目標が無い日も反省があれば出る', () => {
  const days = build({
    goals: [goal('u2', '2026-12-27', 'b'), goal('u1', '2026-12-27', 'a'), goal('u1', '2027-01-03', '次')],
    items: [item('n1', ['u1'], '2026-12-26')],
  });
  assert.deepEqual(days.map((d) => [d.date, d.member.label, d.goals.length, d.items.length]),
    [['2027-01-03', '部員A', 1, 0], ['2026-12-27', '部員A', 1, 0], ['2026-12-27', '部員B', 1, 0], ['2026-12-26', '部員A', 0, 1]]);
});

test('以前の目標・課題・発見は、同じ人・同じ日の目標と反省にまとまる。コメントは元の添字を持つ', () => {
  const old = summarize([{ id: 'r1', people: ['旧 一'], practice: { startMs: at('2026-12-27') }, wind: { speed: 7.2 },
    notes: { goal: '前の目標', issue: '前の課題', discovery: '前の発見' } }],
  { r1: { goalDone: true, comments: { issue: [{ text: 'AI', ts: 1, ai: true }, { text: '人', ts: 2, author: '部員B' }] } } });
  const [day, ...rest] = build({ goals: [goal('u1', '2026-12-27', 'アプリの目標', [reply('c1', '返信')])], items: [item('n1', ['u1'], '2026-12-27')] }, old);
  assert.equal(rest.length, 0);
  assert.deepEqual(day.goals.map((g) => [g.src, g.text, g.comments.length]), [['app', 'アプリの目標', 1], ['old', '前の目標', 0]]);
  assert.equal(day.goals[1].done, true);
  assert.deepEqual(day.items.map((i) => [i.src, i.tag, i.text, i.speed]), [['app', '', 'n1', null], ['old', '課題', '前の課題', 7.2], ['old', '発見', '前の発見', 7.2]]);
  assert.deepEqual(day.items[1].comments.map((c) => [c.idx, c.text]), [[0, 'AI'], [1, '人']]);
  const keys = [...day.goals, ...day.items].map((x) => x.key);
  assert.equal(new Set(keys).size, keys.length);
});

test('宛先が何人もいるコメントは、それぞれの人の日に、別の key で出る', () => {
  const days = build({ items: [item('c1', ['u1', 'u2'], '2026-12-27', [], { kind: 'comment', author: { userId: 'u9', name: 'コーチ' }, canDelete: false, shared: false })] });
  assert.deepEqual(days.map((d) => [d.member.label, d.items[0].author, d.items[0].tag, d.items[0].shared, d.items[0].canEdit]),
    [['部員A', 'コーチ', 'コメント', true, false], ['部員B', 'コーチ', 'コメント', true, false]]);
  assert.notEqual(days[0].items[0].key, days[1].items[0].key);
});

test('共有ログイン(board が無い)でも、以前の分だけで出る', () => {
  const old = summarize([{ id: 'r1', people: ['いない人'], createdAt: at('2026-11-29'), notes: { issue: 'x' } }], {});
  const [day] = buildDays({ board: null, old, roster });
  assert.deepEqual([day.member.label, day.date, day.items[0].speed], ['いない人', '2026-11-29', null]);
});

test('種類で絞ると、当てはまる反省がある日だけ。部員でも絞れる', () => {
  const days = build({ goals: [goal('u1', '2026-12-20', 'g')],
    items: [item('a', ['u1'], '2026-12-27', ['upwind', 'rig']), item('b', ['u1'], '2026-12-27', ['tactics']), item('c', ['u2'], '2026-12-26', ['upwind'])] });
  assert.deepEqual(filterDays(days, { kind: 'upwind' }).map((d) => d.items.map((i) => i.id)), [['a'], ['c']]);
  assert.deepEqual(filterDays(days, { kind: 'upwind', member: '旧 一' }).map((d) => d.items.map((i) => i.id)), [['a']]);
  assert.deepEqual(filterDays(days, { member: '旧 一' }).map((d) => d.date), ['2026-12-27', '2026-12-20']);
  assert.equal(filterDays(days).length, 3);
});

test('種類で絞ると、コメントに付けた種類も当てはまる。目標は当てはまるコメントだけ残る', () => {
  const tagged = (id, attributes) => ({ ...reply(id, id), attributes });
  const days = build({
    goals: [goal('u1', '2026-12-27', 'g', [tagged('g1', ['start']), tagged('g2', [])]), goal('u1', '2026-12-20', 'h', [tagged('g3', [])])],
    items: [item('a', ['u1'], '2026-12-26', [], { comments: [tagged('c1', ['start']), tagged('c2', ['foiling'])] }), item('b', ['u1'], '2026-12-27', ['rig'])],
  });
  assert.deepEqual(filterDays(days, { kind: 'start' }).map((d) => [d.date, d.goals.map((g) => g.comments.map((c) => c.id)), d.items.map((i) => i.comments.map((c) => [c.id, c.kinds]))]),
    [['2026-12-27', [['g1']], []], ['2026-12-26', [], [[['c1', ['start']], ['c2', []]]]]]);
});

test('以前の課題・発見とそのコメントに付けた種類も出て、絞れる', () => {
  const old = summarize([{ id: 'r1', people: ['旧 一'], practice: { startMs: at('2026-12-27') }, notes: { issue: 'i', discovery: 'd' } }],
    { r1: { kinds: { issue: ['upwind', 'start'] }, comments: { discovery: [{ text: 'x', ts: 1, kinds: ['tactics'] }] } } });
  const days = build({}, old);
  assert.deepEqual(days[0].items.map((i) => [i.tag, i.kinds]), [['課題', ['start', 'upwind']], ['発見', []]]);
  assert.deepEqual(filterDays(days, { kind: 'tactics' })[0].items.map((i) => i.tag), ['発見']);
});

test('反省を書く日: 見ている日 → 直近 14 日の最後の練習日 → 今日。先の日は選べない', () => {
  const calendar = [{ date: '2026-12-27' }, { date: '2027-01-03' }, { date: '2026-12-20' }];
  const today = '2026-12-29';
  assert.deepEqual(noteDates({ calendar, days: [], today, current: null }), { dates: ['2026-12-29', '2026-12-27', '2026-12-20'], initial: '2026-12-27' });
  assert.equal(noteDates({ calendar, days: [], today, current: '2026-12-20' }).initial, '2026-12-20');
  assert.equal(noteDates({ calendar, days: [], today, current: '2027-01-03' }).initial, '2026-12-27');
  assert.equal(noteDates({ calendar: [{ date: '2026-12-01' }], days: [], today, current: null }).initial, today);
});

test('日付の表示は、今年でなければ年を付ける。種類はサーバと同じ', () => {
  assert.equal(dayLabel('2026-12-27', '2026-12-29'), '12/27（日）');
  assert.equal(dayLabel('2027-01-03', '2026-12-29'), '2027/1/3（日）');
  assert.deepEqual(KINDS.slice(1).map((k) => k.key), COMMENT_ATTRIBUTES);
});

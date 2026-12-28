// test/calendar-api.test.js — 022: ホームのカレンダー・練習日ごとの目標・反省の練習日ごとの並び(group=day)・退会。合成データのみ。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, clock, T0 } from './helpers/apiHarness.js';
import { validateCalendarCreate, validatePracticeGoal } from '../server/domain/calendar.js';

let h;
before(async () => { if (!skip) h = await startApi(); });
after(async () => { if (h) await h.close(); });
const json = async (r, status = 200) => { assert.equal(r.status, status, await r.clone().text()); return r.json(); };
const code = async (r, status) => (await json(r, status)).error.code;
const path = (org) => (org ? `/api/orgs/${org.id}/calendar-days` : '/api/me/calendar-days');
const add = async (u, org, body) => (await json(await h.call('POST', path(org), u.tok, body), 201)).days;
const list = async (u, org) => (await json(await h.call('GET', path(org), u.tok))).days;

test('検証: 50 字・100 字は見た目の文字で数え、改行は空白にする', () => {
  const day = (note) => validateCalendarCreate({ kind: 'practice', dates: ['2027-01-09'], note });
  assert.equal(day('👨‍👩‍👧'.repeat(50)).ok, true);
  assert.equal(day('あ'.repeat(51)).ok, false);
  assert.equal(day('8:30 集合\n 船の片づけ').value.note, '8:30 集合 船の片づけ');
  assert.equal(day('  ').value.note, null);
  assert.equal(validatePracticeGoal({ text: 'あ'.repeat(100) }).ok, true);
  assert.equal(validatePracticeGoal({ text: 'あ'.repeat(101) }).ok, false);
  for (const b of [null, {}, { kind: 'x', dates: ['2027-01-09'] }, { kind: 'practice', dates: [] }, { kind: 'practice', dates: ['2027-02-29'] },
    { kind: 'race', dates: ['2027-01-09'] }, { kind: 'race', dates: ['2027-01-09'], name: ' ' }, { kind: 'practice', dates: ['2027-01-09'], note: 5 }]) {
    assert.equal(validateCalendarCreate(b).ok, false, JSON.stringify(b));
  }
});

test('組織のカレンダー: 管理者でない部員も、入れて・直して・消せる。日付の順に全員へ同じものが見える', { skip }, async () => {
  const [a, b, c] = [h.mkUser(), h.mkUser(), h.mkUser()];
  const org = h.mkOrg(a, b, c);
  const race = await add(b, org, { kind: 'race', dates: ['2027-03-21', '2027-03-20'], name: '春季', venue: '江の島', note: '受付 7:30' });
  assert.deepEqual(race.map((d) => [d.date, d.name, d.venue, d.note]), [['2027-03-20', '春季', '江の島', '受付 7:30'], ['2027-03-21', '春季', '江の島', '受付 7:30']]);
  const [p] = await add(b, org, { kind: 'practice', dates: ['2027-01-09'], name: '捨てる', note: '9:00' });
  assert.deepEqual(p, { id: p.id, kind: 'practice', date: '2027-01-09', name: null, venue: null, note: '9:00' });
  assert.deepEqual(await list(c, org), [p, ...race]);

  const q = await json(await h.call('PATCH', `${path(org)}/${p.id}`, c.tok, { note: '', date: '2027-01-10' }));
  assert.deepEqual([q.date, q.note], ['2027-01-10', null]);
  assert.equal(await code(await h.call('PATCH', `${path(org)}/${p.id}`, c.tok, { kind: 'race' }), 422), 'invalid_input');
  assert.equal(await code(await h.call('PATCH', `${path(org)}/${p.id}`, c.tok, {}), 422), 'invalid_input');
  assert.equal((await h.call('DELETE', `${path(org)}/${p.id}`, c.tok)).status, 204);
  assert.equal((await h.call('DELETE', `${path(org)}/${p.id}`, c.tok)).status, 404);
  assert.deepEqual(await list(a, org), race);
});

test('練習は同じ日に重ならない。空の連絡事項では消さず、書けば置きかわる。移す先が埋まっていれば 409', { skip }, async () => {
  const a = h.mkUser(); const org = h.mkOrg(a);
  const [x] = await add(a, org, { kind: 'practice', dates: ['2027-01-09'], note: '最初' });
  const two = await add(a, org, { kind: 'practice', dates: ['2027-01-09', '2027-01-10'] });
  assert.deepEqual([two[0].id, two[0].note, two[1].note], [x.id, '最初', null]);
  assert.equal((await add(a, org, { kind: 'practice', dates: ['2027-01-09'], note: '次' }))[0].note, '次');
  await add(a, org, { kind: 'race', dates: ['2027-01-09'], name: '記録会' }); // 大会は同じ日でも別
  assert.equal((await list(a, org)).length, 3);
  assert.equal(await code(await h.call('PATCH', `${path(org)}/${x.id}`, a.tok, { date: '2027-01-10' }), 409), 'day_taken');
});

test('上限を超えるまとめ入れは、1 件も入れない', { skip }, async () => {
  const a = h.mkUser(); const org = h.mkOrg(a);
  const ins = h.db.prepare("INSERT INTO calendar_days (id, org_id, kind, date, name, created_at, updated_at) VALUES (?, ?, 'race', '2027-05-01', 'x', 1, 1)");
  for (let i = 0; i < 1999; i++) ins.run(`cd_l${i}`, org.id);
  assert.equal(await code(await h.call('POST', path(org), a.tok, { kind: 'practice', dates: ['2027-01-09', '2027-01-10'] }), 409), 'calendar_limit_reached');
  assert.equal((await list(a, org)).length, 1999);
});

test('組織の外の人・ほかの組織・未ログインには読めず書けない。個人のカレンダーは本人だけ', { skip }, async () => {
  const [a, z] = [h.mkUser(), h.mkUser()];
  const org = h.mkOrg(a); const other = h.mkOrg(z);
  const [d] = await add(a, org, { kind: 'practice', dates: ['2027-01-09'] });
  const body = { kind: 'practice', dates: ['2027-01-09'] };
  assert.equal((await h.call('GET', path(org), z.tok)).status, 404);
  assert.equal((await h.call('POST', path(org), z.tok, body)).status, 404);
  for (const p of [path(org), path(other), path(null)]) {
    assert.equal((await h.call('PATCH', `${p}/${d.id}`, z.tok, { note: 'x' })).status, 404);
    assert.equal((await h.call('DELETE', `${p}/${d.id}`, z.tok)).status, 404);
  }
  assert.equal((await h.call('GET', path(org))).status, 401);
  assert.equal((await h.call('GET', '/api/me/practice-goals')).status, 401);
  await add(z, null, body);
  assert.equal((await list(z, null)).length, 1);
  assert.deepEqual(await list(a, null), []);
  assert.deepEqual((await list(a, org)).map((x) => x.id), [d.id]);
});

test('目標: 本人だけ。書きかえ・空で消す・不正な日付は 422', { skip }, async () => {
  const [a, b] = [h.mkUser(), h.mkUser()];
  const put = (u, date, text) => h.call('PUT', `/api/me/practice-goals/${date}`, u.tok, { text });
  const goals = async (u) => (await json(await h.call('GET', '/api/me/practice-goals', u.tok))).goals;
  await json(await put(a, '2027-01-10', 'b')); await json(await put(a, '2027-01-09', 'a'));
  assert.deepEqual(await json(await put(a, '2027-01-09', ' タック\n3艇身 ')), { date: '2027-01-09', text: 'タック\n3艇身' });
  assert.deepEqual(await goals(a), [{ date: '2027-01-09', text: 'タック\n3艇身' }, { date: '2027-01-10', text: 'b' }]);
  assert.deepEqual(await goals(b), []);
  await json(await put(a, '2027-01-10', ''));
  assert.equal((await goals(a)).length, 1);
  assert.equal((await put(a, '2027-02-30', 'x')).status, 422);
  assert.equal((await put(a, '%zz', 'x')).status, 422);
});

test('反省の一覧 group=day: 練習日の新しい順。後から書いても練習日に入り、note は選んだ日。ページをまたいでも抜けない', { skip }, async () => {
  const a = h.mkUser(); const org = h.mkOrg(a); const hd = { 'x-sailviz-org': org.id };
  const { fin } = await h.recordFull(a, { visibility: 'org' }, hd); // 2026-10-26
  const DAY = 86_400_000;
  const put = (id, targetType, targetId, now, over = {}) => h.comments.insert({ id, orgId: targetType === 'note' ? null : org.id, targetType, targetId, text: id, authorUserId: a.user.id, now, ...over });
  put('late', 'day', fin.attachedTo.id, T0 + 5 * DAY);
  put('same', 'day', fin.attachedTo.id, T0);
  put('plain', 'note', a.user.id, T0 + 2 * DAY);
  const chosen = await json(await h.call('POST', '/api/comments', a.tok, { targetType: 'note', text: '選んだ', practiceDate: '2026-10-27' }), 201);
  const get = async (q) => json(await h.call('GET', `/api/me/reflection-feed?${q}`, a.tok, undefined, hd));
  const want = [['plain', '2026-10-28'], [chosen.id, '2026-10-27'], ['late', '2026-10-26'], ['same', '2026-10-26']];
  assert.deepEqual((await get('group=day')).items.map((x) => [x.id, x.practiceDate]), want);
  const seen = []; let cursor = '';
  do {
    const r = await get(`group=day&limit=1&cursor=${encodeURIComponent(cursor)}`);
    seen.push(...r.items.map((x) => x.id)); cursor = r.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, want.map((x) => x[0]));
  const old = await get('');
  assert.deepEqual(old.items.map((x) => x.id), ['late', 'plain', 'same', chosen.id]); // 従来は書いた順
  assert.equal('practiceDate' in old.items[0], false);
  for (const q of ['group=week', 'group=day&cursor=5:x', 'group=day&cursor=2026-13-01:5:x', 'cursor=2026-10-26:5:x']) {
    assert.equal((await h.call('GET', `/api/me/reflection-feed?${q}`, a.tok, undefined, hd)).status, 422, q);
  }
});

test('practiceDate は note だけ', { skip }, async () => {
  const a = h.mkUser();
  const post = (b) => h.call('POST', '/api/comments', a.tok, { text: 'x', ...b });
  assert.equal((await post({ targetType: 'day', targetId: 'pd', practiceDate: '2026-10-27' })).status, 422);
  assert.equal((await post({ targetType: 'note', practiceDate: '2026-10-32' })).status, 422);
});

test('退会: 目標と個人の予定は消え、組織の予定は入れた人だけ外れて残る', { skip }, async () => {
  const { eraseUserData } = await import('../server/db/eraseUserData.js');
  const [a, b] = [h.mkUser(), h.mkUser()]; const org = h.mkOrg(a, b);
  await add(b, org, { kind: 'practice', dates: ['2027-01-09'] });
  await add(b, null, { kind: 'practice', dates: ['2027-01-09'] });
  await json(await h.call('PUT', '/api/me/practice-goals/2027-01-09', b.tok, { text: 'x' }));
  eraseUserData(h.db, { userId: b.user.id, now: clock });
  assert.equal((await list(a, org)).length, 1);
  const n = (sql) => Number(h.db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get(b.user.id).n);
  assert.equal(n('calendar_days WHERE created_by_user_id = ?') + n('calendar_days WHERE owner_user_id = ?') + n('practice_goals WHERE user_id = ?'), 0);
});

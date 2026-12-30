// test/progress-days-api.test.js — アプリの反省タブ(GET /api/orgs/:id/progress-days)。Web の練習進捗と同じ中身。合成データのみ。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip } from './helpers/apiHarness.js';

let h;
before(async () => { if (!skip) h = await startApi(); });
after(async () => { if (h) await h.close(); });
const json = async (r, status = 200) => { assert.equal(r.status, status, await r.clone().text()); return r.json(); };
const setup = (n = 2) => { const us = Array.from({ length: n }, () => h.mkUser()); return [...us, h.mkOrg(...us)]; };
const days = async (u, org) => json(await h.call('GET', `/api/orgs/${org.id}/progress-days`, u.tok));
const post = async (u, body) => json(await h.call('POST', '/api/comments', u.tok, body), 201);
const inOrg = (org) => ({ 'x-sailviz-org': org.id });
const items = (v) => v.days.flatMap((d) => d.items);

// 以前の反省(Web の練習に入っているもの)。people は名簿の名前。
async function oldReflection(u, org, id, notes, startMs = Date.UTC(2026, 9, 25, 15)) {
  return json(await h.call('POST', '/api/projects', u.tok, {
    name: `${id}.sailviz.json`, project: { practiceDate: startMs, tracks: [], reflections: [{ id, people: [u.user.name], createdAt: startMs, practice: { startMs }, wind: { speed: 4.2 }, notes }] },
  }, inOrg(org)), 201);
}

test('部員の目標・反省・返信と、以前の目標・課題・発見が日ごとに出る', { skip }, async () => {
  const [a, b, org] = setup();
  await json(await h.call('PUT', '/api/me/practice-goals/2027-01-09', a.tok, { text: '目標', orgId: org.id }));
  const n = await post(a, { targetType: 'note', text: '反省', practiceDate: '2027-01-09', orgId: org.id, attributes: ['upwind'] });
  await post(b, { targetType: 'comment', targetId: n.id, text: '反省へ' });
  await post(b, { targetType: 'goal', targetId: `${a.user.id}:2027-01-09`, text: '目標へ' });
  await oldReflection(a, org, 'refl_old1', { goal: '前の目標', issue: '前の課題', discovery: '前の発見' });
  await json(await h.call('PUT', '/api/overlays/progress', b.tok, {
    refl_old1: { issueStage: 0, goalDone: true, kinds: { issue: ['start'] }, comments: { issue: [{ text: '課題へ', ts: 5, author: b.user.name }, { text: 'AI の文', ts: 6, ai: true }] } },
  }, inOrg(org)));

  assert.deepEqual((await days(b, org)).days, []); // ほかの部員の分は返さない
  const v = await days(a, org);
  assert.deepEqual(v.days.map((d) => d.date), ['2027-01-09', '2026-10-26']);
  const [now, old] = v.days;
  assert.deepEqual([now.goals[0].text, now.goals[0].targetId, now.goals[0].comments.map((c) => c.text)], ['目標', `${a.user.id}:2027-01-09`, ['目標へ']]);
  assert.deepEqual(now.items.map((i) => [i.src, i.text, i.kinds, i.comments.map((c) => [c.name, c.text, c.canEdit])]), [['app', '反省', ['upwind'], [[b.user.name, '反省へ', false]]]]);
  assert.deepEqual([now.items[0].entry.id, now.items[0].entry.targetType, now.items[0].entry.practiceDate, now.items[0].entry.canEdit], [n.id, 'note', '2027-01-09', true]);
  assert.deepEqual(old.goals.map((g) => [g.src, g.text, g.done]), [['old', '前の目標', true]]);
  assert.deepEqual(old.items.map((i) => [i.tag, i.text, i.kinds, i.speed]), [['課題', '前の課題', ['start'], 4.2], ['発見', '前の発見', [], 4.2]]);
  assert.deepEqual(old.items[0].comments.map((c) => [c.name, c.text, c.ai, c.canEdit]), [[b.user.name, '課題へ', false, false], ['AI', 'AI の文', true, false]]);
  await post(a, { targetType: 'note', text: '自分だけ', practiceDate: '2027-01-09' });
  assert.equal(items(await days(a, org)).find((i) => i.text === '自分だけ').shared, false);
});

test('自分のところには、ほかの組織と個人の練習日の分も出る(反省の一覧と同じ)', { skip }, async () => {
  const [a, b, org] = setup(); const other = h.mkOrg(a, b);
  h.db.prepare("INSERT INTO practice_days (id, org_id, date, created_at, updated_at) VALUES ('pd_other', ?, '2027-01-02', 1, 1)").run(other.id);
  h.db.prepare("INSERT INTO practice_days (id, owner_user_id, date, created_at, updated_at) VALUES ('pd_mine', ?, '2027-01-03', 1, 1)").run(a.user.id);
  await post(b, { targetType: 'day', targetId: 'pd_other', text: 'ほかの組織から', mentions: [a.user.id] });
  await post(a, { targetType: 'day', targetId: 'pd_mine', text: '個人の日' });
  const feed = await json(await h.call('GET', '/api/me/reflection-feed?group=day', a.tok));
  const mine = await days(a, org);
  assert.deepEqual(items(mine).map((i) => i.entry), feed.items);
  assert.deepEqual(mine.days.map((d) => d.date), ['2027-01-03', '2027-01-02']);
  assert.deepEqual((await days(b, org)).days, []); // 書いた b には、この組織の一覧では出さない
  // Web の一覧(progress-board)は変わらない
  assert.deepEqual((await json(await h.call('GET', `/api/orgs/${org.id}/progress-board`, a.tok))).items, []);
});

test('組織の外には出ない。ほかの組織の以前の反省と、ブロックした人のコメントは出ない', { skip }, async () => {
  const [a, b, org] = setup(); const z = h.mkUser(); const other = h.mkOrg(z, a);
  assert.equal((await h.call('GET', `/api/orgs/${org.id}/progress-days`, z.tok)).status, 404);
  assert.equal((await h.call('GET', `/api/orgs/${org.id}/progress-days`)).status, 401);
  await oldReflection(a, other, 'refl_other', { issue: 'よその組織の課題' });
  await oldReflection(a, org, 'refl_a', { issue: '自分の課題' });
  await json(await h.call('PUT', '/api/overlays/progress', b.tok, { refl_a: { issueStage: 0, goalDone: false, comments: { issue: [{ text: 'bから', ts: 5, author: b.user.name }] } } }, inOrg(org)));
  // 表示中の組織が別でも、指した組織の分を返す
  const v = await json(await h.call('GET', `/api/orgs/${org.id}/progress-days`, a.tok, undefined, inOrg(other)));
  assert.deepEqual(items(v).map((i) => [i.text, i.comments.map((c) => c.text)]), [['自分の課題', ['bから']]]);
  const n = await post(b, { targetType: 'note', text: 'bの反省', practiceDate: '2027-01-09', orgId: org.id });
  await h.call('POST', '/api/blocks', a.tok, { targetType: 'comment', targetId: n.id });
  assert.deepEqual(items(await days(a, org)).map((i) => [i.text, i.comments]), [['自分の課題', []]]);
});

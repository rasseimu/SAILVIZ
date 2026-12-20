// test/goals-api.test.js — アプリ刷新のサーバ API(016): 立場(accountKind)・ロードマップの期間・大会・組織の目標。合成データのみ。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, clock } from './helpers/apiHarness.js';

const FAST = { N: 1024, r: 8, p: 3, keyLen: 32, saltLen: 16 };
const PW = 'pw-secret-1';
const REG = { email: 'taro@example.test', password: PW, name: 'テスト太郎', affiliationText: 'テスト部', agreedAt: 1_699_999_000_000 };

let h;
before(async () => { if (!skip) h = await startApi({ authOptions: { now: () => clock, hashParams: FAST } }); });
after(async () => { if (h) await h.close(); });

const json = async (r) => ({ status: r.status, body: await r.json().catch(() => null) });
const n = (sql, ...args) => Number(h.db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get(...args).n);
// 登録は IP ごとに 1 時間 10 回まで(失敗も数える)。呼び出しごとに別の IP(fly-client-ip)を名乗る。
let seq = 0;
const register = (over = {}) => {
  seq += 1;
  return h.call('POST', '/api/auth/register', null, { ...REG, email: `reg${seq}@example.test`, ...over }, { 'fly-client-ip': `10.1.0.${seq}` });
};

// ---- 立場(accountKind) ----

test('register: accountKind を受けて user に返し、GET /api/me とログインにも出る', { skip }, async () => {
  for (const kind of ['player', 'coach', 'ob']) {
    const r = await register({ accountKind: kind });
    assert.equal(r.status, 200);
    const { token, user } = await r.json();
    assert.equal(user.accountKind, kind);
    assert.equal(h.accounts.getUser(user.id).account_kind, kind);
    const me = await (await h.call('GET', '/api/me', token)).json();
    assert.equal(me.user.accountKind, kind);
    const login = await (await h.call('POST', '/api/auth/login', null, { email: user.email, password: PW })).json();
    assert.equal(login.user.accountKind, kind);
  }
});

test('register: accountKind を送らない従来の入力も通り、accountKind は null', { skip }, async () => {
  const r = await register();
  assert.equal(r.status, 200);
  const { token, user } = await r.json();
  assert.equal(user.accountKind, null);
  assert.equal((await (await h.call('GET', '/api/me', token)).json()).user.accountKind, null);
  assert.equal(h.accounts.getUser(user.id).account_kind, null);
});

test('register: 不正な accountKind は 422 で、アカウントは作られない', { skip }, async () => {
  const before = n('users');
  for (const bad of ['admin', '', 'Coach', ' coach', 5, null, true, [], {}, ['coach']]) {
    const r = await register({ accountKind: bad });
    assert.equal(r.status, 422, JSON.stringify(bad));
    assert.equal((await r.json()).error.code, 'invalid_input');
  }
  assert.equal(n('users'), before);
});

test('register: affiliationText は今までどおり空を許さない', { skip }, async () => {
  assert.equal((await register({ accountKind: 'player', affiliationText: '' })).status, 422);
  assert.equal((await register({ accountKind: 'player', affiliationText: '  ' })).status, 422);
  const { affiliationText, ...rest } = REG; void affiliationText;
  assert.equal((await h.call('POST', '/api/auth/register', null, { ...rest, email: 'noaff@example.test', accountKind: 'player' }, { 'fly-client-ip': '10.2.0.1' })).status, 422);
});

test('PATCH /api/me: accountKind だけでも、ほかの項目と一緒でも更新できる。不正は 422 で変わらない', { skip }, async () => {
  const { token, user } = await (await register()).json();
  const r = await h.call('PATCH', '/api/me', token, { accountKind: 'coach' });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).user.accountKind, 'coach');
  const r2 = await h.call('PATCH', '/api/me', token, { accountKind: 'ob', name: '改名' });
  assert.equal(r2.status, 200);
  const u2 = (await r2.json()).user;
  assert.equal(u2.accountKind, 'ob'); assert.equal(u2.name, '改名');
  for (const bad of ['admin', '', null, 3]) {
    const r3 = await h.call('PATCH', '/api/me', token, { accountKind: bad });
    assert.equal(r3.status, 422, JSON.stringify(bad));
  }
  assert.equal(h.accounts.getUser(user.id).account_kind, 'ob');
  // accountKind を送らない更新は立場を変えない
  assert.equal((await h.call('PATCH', '/api/me', token, { name: 'もう一度' })).status, 200);
  assert.equal(h.accounts.getUser(user.id).account_kind, 'ob');
  assert.equal((await h.call('PATCH', '/api/me', token, {})).status, 422);
});

// ---- ロードマップの期間 ----

const ms = (over = {}) => ({ id: 'm1', title: '風下マークを速く回る', done: false, doneAt: null, ...over });

test('GET /api/me/roadmap: 無ければ空と期間 null、PUT で期間を保存して GET で返る', { skip }, async () => {
  const u = h.mkUser();
  assert.deepEqual(await (await h.call('GET', '/api/me/roadmap', u.tok)).json(), { goal: '', milestones: [], goalStartDate: null, goalWeeks: null });
  const body = { goal: '全日本で入賞', milestones: [ms()], goalStartDate: '2027-04-05', goalWeeks: 20 };
  const p = await h.call('PUT', '/api/me/roadmap', u.tok, body);
  assert.equal(p.status, 200);
  assert.deepEqual(await p.json(), body);
  assert.deepEqual(await (await h.call('GET', '/api/me/roadmap', u.tok)).json(), body);
  const row = h.db.prepare('SELECT goal_start_date, goal_weeks FROM roadmaps WHERE user_id = ?').get(u.user.id);
  assert.deepEqual({ ...row }, { goal_start_date: '2027-04-05', goal_weeks: 20 });
});

test('PUT /api/me/roadmap: 期間のキーが無ければ今の値を残し、null なら消す', { skip }, async () => {
  const u = h.mkUser();
  const put = (b) => h.call('PUT', '/api/me/roadmap', u.tok, b);
  await put({ goal: 'a', milestones: [], goalStartDate: '2027-04-05', goalWeeks: 20 });
  assert.deepEqual(await (await put({ goal: 'b', milestones: [ms()] })).json(), { goal: 'b', milestones: [ms()], goalStartDate: '2027-04-05', goalWeeks: 20 });
  assert.deepEqual(await (await put({ goal: 'c', milestones: [], goalWeeks: 8 })).json(), { goal: 'c', milestones: [], goalStartDate: '2027-04-05', goalWeeks: 8 });
  assert.deepEqual(await (await put({ goal: 'd', milestones: [], goalStartDate: '2027-05-01' })).json(), { goal: 'd', milestones: [], goalStartDate: '2027-05-01', goalWeeks: 8 });
  assert.deepEqual(await (await put({ goal: 'e', milestones: [], goalStartDate: null })).json(), { goal: 'e', milestones: [], goalStartDate: null, goalWeeks: 8 });
  assert.deepEqual(await (await put({ goal: 'f', milestones: [], goalStartDate: null, goalWeeks: null })).json(), { goal: 'f', milestones: [], goalStartDate: null, goalWeeks: null });
  assert.equal(n('roadmaps WHERE user_id = ?', u.user.id), 1);
});

test('PUT /api/me/roadmap: 期間なしで作った行に、あとから期間を足せる。端の値(1 と 52・うるう日)も通る', { skip }, async () => {
  const u = h.mkUser();
  assert.equal((await h.call('PUT', '/api/me/roadmap', u.tok, { goal: 'a', milestones: [] })).status, 200);
  for (const [d, w] of [['2028-02-29', 1], ['2027-12-31', 52], ['2027-01-01', 26]]) {
    const r = await h.call('PUT', '/api/me/roadmap', u.tok, { goal: 'a', milestones: [], goalStartDate: d, goalWeeks: w });
    assert.deepEqual(await r.json(), { goal: 'a', milestones: [], goalStartDate: d, goalWeeks: w });
  }
});

test('PUT /api/me/roadmap: 期間の形が違えば 422 で、何も書かない', { skip }, async () => {
  const u = h.mkUser();
  const base = { goal: 'a', milestones: [] };
  const bad = [
    { goalStartDate: '2027-02-29' }, { goalStartDate: '2026-02-30' }, { goalStartDate: '2027-13-01' }, { goalStartDate: '2027-00-10' },
    { goalStartDate: '2027/04/05' }, { goalStartDate: '20270405' }, { goalStartDate: '2027-4-5' }, { goalStartDate: ' 2027-04-05' },
    { goalStartDate: '2027-04-05T00:00:00Z' }, { goalStartDate: '' }, { goalStartDate: 20270405 }, { goalStartDate: true }, { goalStartDate: [] },
    { goalWeeks: 0 }, { goalWeeks: 53 }, { goalWeeks: -1 }, { goalWeeks: 1.5 }, { goalWeeks: '4' }, { goalWeeks: true }, { goalWeeks: [] },
  ];
  for (const o of bad) assert.equal((await h.call('PUT', '/api/me/roadmap', u.tok, { ...base, ...o })).status, 422, JSON.stringify(o));
  assert.equal(n('roadmaps WHERE user_id = ?', u.user.id), 0);
  await h.call('PUT', '/api/me/roadmap', u.tok, { ...base, goalStartDate: '2027-04-05', goalWeeks: 10 });
  assert.equal((await h.call('PUT', '/api/me/roadmap', u.tok, { goal: 'b', milestones: [], goalWeeks: 99 })).status, 422);
  assert.deepEqual(await (await h.call('GET', '/api/me/roadmap', u.tok)).json(), { goal: 'a', milestones: [], goalStartDate: '2027-04-05', goalWeeks: 10 });
});

// ---- 大会(/api/me/events) ----

const ev = (over = {}) => ({ name: '全日本', eventDate: '2027-08-01', ...over });
const evJson = (e) => ({ id: e.id, name: e.name, eventDate: e.eventDate, venue: e.venue ?? null, pinned: !!e.pinned });
const list = async (u) => (await (await h.call('GET', '/api/me/events', u.tok)).json()).events;

test('events: 未ログインは 401(一覧・追加・変更・削除)', { skip }, async () => {
  for (const [m, p, b] of [['GET', '/api/me/events'], ['POST', '/api/me/events', ev()], ['PATCH', '/api/me/events/ev_x', { name: 'x' }], ['DELETE', '/api/me/events/ev_x']]) {
    const r = await h.call(m, p, null, b);
    assert.equal(r.status, 401, `${m} ${p}`);
    assert.equal((await r.json()).error.code, 'unauthorized');
  }
});

test('events: 追加は 201 で 1 件の形を返し、一覧は eventDate の昇順(同じ日は追加順)', { skip }, async () => {
  const u = h.mkUser();
  assert.deepEqual(await (await h.call('GET', '/api/me/events', u.tok)).json(), { events: [] });
  const r = await h.call('POST', '/api/me/events', u.tok, ev({ name: '全日本', eventDate: '2027-08-01', venue: '江の島' }));
  assert.equal(r.status, 201);
  const a = await r.json();
  assert.deepEqual(Object.keys(a).sort(), ['eventDate', 'id', 'name', 'pinned', 'venue']);
  assert.match(a.id, /^ev_[0-9a-f]{10}$/);
  assert.deepEqual({ ...a, id: undefined }, { id: undefined, name: '全日本', eventDate: '2027-08-01', venue: '江の島', pinned: false });
  const b = await (await h.call('POST', '/api/me/events', u.tok, ev({ name: '春の大会', eventDate: '2027-04-10' }))).json();
  const c = await (await h.call('POST', '/api/me/events', u.tok, ev({ name: '同じ日', eventDate: '2027-04-10', venue: '' }))).json();
  assert.equal(b.venue, null); assert.equal(c.venue, null);
  assert.deepEqual(await list(u), [b, c, a]);
  assert.deepEqual((await list(u)).map((e) => e.name), ['春の大会', '同じ日', '全日本']);
  // 自分の分だけ
  assert.deepEqual(await list(h.mkUser()), []);
});

test('events: name・venue・eventDate・pinned の検査(422)。前後の空白は落とす', { skip }, async () => {
  const u = h.mkUser();
  const post = (b) => h.call('POST', '/api/me/events', u.tok, b);
  assert.equal((await post(ev({ name: 'あ'.repeat(100), venue: 'い'.repeat(100) }))).status, 201);
  const trimmed = await (await post(ev({ name: '  空白あり  ', venue: ' 江の島 ' }))).json();
  assert.equal(trimmed.name, '空白あり'); assert.equal(trimmed.venue, '江の島');
  const bad = [
    { name: '' }, { name: '   ' }, { name: 'あ'.repeat(101) }, { name: 5 }, { name: null }, { name: undefined },
    { venue: 'い'.repeat(101) }, { venue: 5 }, { venue: [] },
    { eventDate: undefined }, { eventDate: '' }, { eventDate: '2027-02-29' }, { eventDate: '2027-8-1' }, { eventDate: '2027/08/01' }, { eventDate: 20270801 }, { eventDate: null },
    { pinned: 'yes' }, { pinned: 1 }, { pinned: null },
  ];
  for (const o of bad) assert.equal((await post({ ...ev(), ...o })).status, 422, JSON.stringify(o));
  assert.equal((await post([])).status, 422);
  assert.equal((await post('x')).status, 422);
  assert.equal(n('user_events WHERE user_id = ?', u.user.id), 2);
});

test('events: pinned:true は同じ人のほかの pinned を外す(追加でも更新でも)。別の人には効かない', { skip }, async () => {
  const u = h.mkUser(); const other = h.mkUser();
  const post = async (usr, b) => (await h.call('POST', '/api/me/events', usr.tok, b)).json();
  const a = await post(u, ev({ name: 'A', eventDate: '2027-05-01', pinned: true }));
  const o = await post(other, ev({ name: 'O', pinned: true }));
  assert.equal(a.pinned, true);
  const b = await post(u, ev({ name: 'B', eventDate: '2027-06-01', pinned: true }));
  assert.deepEqual((await list(u)).map((e) => [e.name, e.pinned]), [['A', false], ['B', true]]);
  const c = await post(u, ev({ name: 'C', eventDate: '2027-07-01' })); // pinned 省略 = false。ほかを外さない
  assert.equal(c.pinned, false);
  assert.deepEqual((await list(u)).map((e) => e.pinned), [false, true, false]);
  // 更新: A を pinned にすると B が外れる
  const r = await h.call('PATCH', `/api/me/events/${a.id}`, u.tok, { pinned: true });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).pinned, true);
  assert.deepEqual((await list(u)).map((e) => [e.name, e.pinned]), [['A', true], ['B', false], ['C', false]]);
  // false にすると誰も pinned でない
  assert.equal((await (await h.call('PATCH', `/api/me/events/${a.id}`, u.tok, { pinned: false })).json()).pinned, false);
  assert.equal((await list(u)).filter((e) => e.pinned).length, 0);
  // もう一度 true にしても pinned は 1 つ
  await h.call('PATCH', `/api/me/events/${b.id}`, u.tok, { pinned: true });
  await h.call('PATCH', `/api/me/events/${b.id}`, u.tok, { pinned: true });
  assert.equal((await list(u)).filter((e) => e.pinned).length, 1);
  assert.deepEqual((await list(other)).map((e) => [e.id, e.pinned]), [[o.id, true]]);
  assert.equal(b.id !== c.id, true);
});

test('events: PATCH は送ったキーだけ変える。venue は null か空で消せる。空の更新は 422', { skip }, async () => {
  const u = h.mkUser();
  const a = await (await h.call('POST', '/api/me/events', u.tok, ev({ venue: '江の島', pinned: true }))).json();
  const patch = async (b) => json(await h.call('PATCH', `/api/me/events/${a.id}`, u.tok, b));
  assert.deepEqual((await patch({ name: '改名' })).body, { ...a, name: '改名' });
  assert.deepEqual((await patch({ eventDate: '2027-09-01' })).body, { ...a, name: '改名', eventDate: '2027-09-01' });
  assert.equal((await patch({ venue: null })).body.venue, null);
  assert.equal((await patch({ venue: '葉山' })).body.venue, '葉山');
  assert.equal((await patch({ venue: '' })).body.venue, null);
  assert.equal((await patch({})).status, 422);
  for (const bad of [{ name: '' }, { name: 'あ'.repeat(101) }, { eventDate: '2027-02-30' }, { venue: 'い'.repeat(101) }, { pinned: 'x' }, { name: null }, { eventDate: null }]) {
    assert.equal((await patch(bad)).status, 422, JSON.stringify(bad));
  }
  assert.deepEqual(evJson((await list(u))[0]), { ...a, name: '改名', eventDate: '2027-09-01', venue: null });
  assert.equal((await h.call('PATCH', `/api/me/events/${a.id}`, u.tok, [])).status, 422);
});

test('events: 他人の大会・無い大会の変更と削除は 404。削除は 204 で、もう一度は 404', { skip }, async () => {
  const u = h.mkUser(); const other = h.mkUser();
  const a = await (await h.call('POST', '/api/me/events', u.tok, ev())).json();
  for (const [m, b] of [['PATCH', { name: 'x' }], ['DELETE']]) {
    assert.equal((await h.call(m, `/api/me/events/${a.id}`, other.tok, b)).status, 404, m);
    assert.equal((await h.call(m, '/api/me/events/ev_missing', u.tok, b)).status, 404, m);
    assert.equal((await h.call(m, '/api/me/events/%E0%A4%A', u.tok, b)).status, 404, `${m} 壊れた % エスケープ`);
  }
  assert.deepEqual((await list(u)).map((e) => e.id), [a.id]);
  const d = await h.call('DELETE', `/api/me/events/${a.id}`, u.tok);
  assert.equal(d.status, 204);
  assert.deepEqual(await list(u), []);
  assert.equal((await h.call('DELETE', `/api/me/events/${a.id}`, u.tok)).status, 404);
});

test('events: 1 人 200 件まで。超えたら 409 で、削除すれば足せる。別の人には影響しない', { skip }, async () => {
  const u = h.mkUser();
  const ins = h.db.prepare('INSERT INTO user_events (id, user_id, name, event_date, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 1, 1)');
  for (let i = 0; i < 199; i += 1) ins.run(`ev_fill${i}`, u.user.id, `大会${i}`, '2027-08-01');
  assert.equal((await h.call('POST', '/api/me/events', u.tok, ev())).status, 201); // 200 件目
  const over = await h.call('POST', '/api/me/events', u.tok, ev());
  assert.equal(over.status, 409);
  assert.equal((await over.json()).error.code, 'event_limit_reached');
  assert.equal(n('user_events WHERE user_id = ?', u.user.id), 200);
  assert.equal((await h.call('POST', '/api/me/events', h.mkUser().tok, ev())).status, 201);
  assert.equal((await h.call('DELETE', '/api/me/events/ev_fill0', u.tok)).status, 204);
  assert.equal((await h.call('POST', '/api/me/events', u.tok, ev())).status, 201);
  // 200 件のときの更新は 409 にならない
  assert.equal((await h.call('PATCH', '/api/me/events/ev_fill1', u.tok, { name: '更新' })).status, 200);
});

// ---- 組織の目標(/api/orgs/:orgId/goal) ----

const goalPath = (org) => `/api/orgs/${org.id}/goal`;
function setupOrg() {
  const admin = h.mkUser(); const coach = h.mkUser(); const member = h.mkUser(); const outsider = h.mkUser(); const coachOutside = h.mkUser();
  const org = h.mkOrg(admin, coach, member);
  h.accounts.updateUser(coach.user.id, { accountKind: 'coach' });
  h.accounts.updateUser(coachOutside.user.id, { accountKind: 'coach' });
  return { admin, coach, member, outsider, coachOutside, org };
}

test('org goal GET: 部員だけ読める({goal,startDate,weeks,canEdit})。部員でない人・無い組織は 404、未ログインは 401', { skip }, async () => {
  const { admin, coach, member, outsider, coachOutside, org } = setupOrg();
  for (const [u, canEdit] of [[admin, true], [coach, true], [member, false]]) {
    const r = await h.call('GET', goalPath(org), u.tok);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { goal: '', startDate: null, weeks: null, canEdit });
  }
  for (const u of [outsider, coachOutside]) {
    const r = await h.call('GET', goalPath(org), u.tok);
    assert.equal(r.status, 404);
    assert.equal((await r.json()).error.code, 'not_found');
  }
  assert.equal((await h.call('GET', '/api/orgs/o_nothing/goal', admin.tok)).status, 404);
  assert.equal((await h.call('GET', '/api/orgs/%E0%A4%A/goal', admin.tok)).status, 404);
  assert.equal((await h.call('GET', goalPath(org), null)).status, 401);
  assert.equal((await h.call('GET', goalPath(org), 'shared-secret')).status, 401); // 共有トークンは人ではない
});

test('org goal PUT: 管理者と coach の部員が書ける。書いた内容は部員全員に見える', { skip }, async () => {
  const { admin, coach, member, org } = setupOrg();
  const put = async (u, b) => json(await h.call('PUT', goalPath(org), u.tok, b));
  const a = await put(admin, { goal: '全日本で入賞', startDate: '2027-04-05', weeks: 20 });
  assert.equal(a.status, 200);
  assert.deepEqual(a.body, { goal: '全日本で入賞', startDate: '2027-04-05', weeks: 20, canEdit: true });
  const c = await put(coach, { goal: '春に向けて基礎', startDate: '2027-04-12', weeks: 12 });
  assert.equal(c.status, 200);
  for (const [u, canEdit] of [[admin, true], [coach, true], [member, false]]) {
    assert.deepEqual(await (await h.call('GET', goalPath(org), u.tok)).json(), { goal: '春に向けて基礎', startDate: '2027-04-12', weeks: 12, canEdit });
  }
  const row = h.db.prepare('SELECT goal, goal_start_date, goal_weeks FROM orgs WHERE id = ?').get(org.id);
  assert.deepEqual({ ...row }, { goal: '春に向けて基礎', goal_start_date: '2027-04-12', goal_weeks: 12 });
});

test('org goal PUT: 権限のない部員は 403、部員でない人は(coach でも)404。何も書かれない', { skip }, async () => {
  const { member, outsider, coachOutside, org } = setupOrg();
  const r = await h.call('PUT', goalPath(org), member.tok, { goal: '書き換え' });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error.code, 'forbidden');
  for (const u of [outsider, coachOutside]) assert.equal((await h.call('PUT', goalPath(org), u.tok, { goal: '書き換え' })).status, 404);
  assert.equal((await h.call('PUT', '/api/orgs/o_nothing/goal', coachOutside.tok, { goal: 'x' })).status, 404);
  assert.equal((await h.call('PUT', goalPath(org), null, { goal: 'x' })).status, 401);
  assert.equal(h.db.prepare('SELECT goal FROM orgs WHERE id = ?').get(org.id).goal, null);
  // 部員が coach になれば書ける(立場の変更が権限に反映される)
  h.accounts.updateUser(member.user.id, { accountKind: 'coach' });
  assert.equal((await h.call('PUT', goalPath(org), member.tok, { goal: '書けた' })).status, 200);
  // ob や player は書けない
  h.accounts.updateUser(member.user.id, { accountKind: 'ob' });
  assert.equal((await h.call('PUT', goalPath(org), member.tok, { goal: 'だめ' })).status, 403);
});

test('org goal PUT: 別の組織の coach・管理者は、この組織の目標を書けない', { skip }, async () => {
  const { org } = setupOrg();
  const otherAdmin = h.mkUser();
  const other = h.mkOrg(otherAdmin);
  assert.equal((await h.call('PUT', goalPath(org), otherAdmin.tok, { goal: 'x' })).status, 404);
  assert.equal((await h.call('PUT', goalPath(other), otherAdmin.tok, { goal: '自分の組織' })).status, 200);
  assert.equal(h.db.prepare('SELECT goal FROM orgs WHERE id = ?').get(org.id).goal, null);
});

test('org goal PUT: goal は 0〜200 字・期間の形は roadmap と同じ・キーが無ければ今の値を残す', { skip }, async () => {
  const { admin, org } = setupOrg();
  const put = (b) => h.call('PUT', goalPath(org), admin.tok, b);
  assert.equal((await put({ goal: 'あ'.repeat(200) })).status, 200);
  assert.equal((await put({ goal: 'あ'.repeat(201) })).status, 422);
  assert.equal((await put({ goal: 5 })).status, 422);
  assert.equal((await put({ goal: null })).status, 422);
  assert.equal((await put({})).status, 422);
  assert.equal((await put([])).status, 422);
  for (const o of [{ startDate: '2027-02-29' }, { startDate: '2027/04/05' }, { startDate: 20270405 }, { startDate: '' }, { weeks: 0 }, { weeks: 53 }, { weeks: 2.5 }, { weeks: '3' }]) {
    assert.equal((await put({ goal: 'x', ...o })).status, 422, JSON.stringify(o));
  }
  assert.deepEqual(await (await h.call('GET', goalPath(org), admin.tok)).json(), { goal: 'あ'.repeat(200), startDate: null, weeks: null, canEdit: true });
  assert.deepEqual(await (await put({ goal: '', startDate: '2027-04-05', weeks: 10 })).json(), { goal: '', startDate: '2027-04-05', weeks: 10, canEdit: true });
  assert.deepEqual(await (await put({ goal: '次' })).json(), { goal: '次', startDate: '2027-04-05', weeks: 10, canEdit: true });
  assert.deepEqual(await (await put({ goal: '次', weeks: null })).json(), { goal: '次', startDate: '2027-04-05', weeks: null, canEdit: true });
  assert.deepEqual(await (await put({ goal: '次', startDate: null })).json(), { goal: '次', startDate: null, weeks: null, canEdit: true });
  // 組織ごとに別
  const other = h.mkUser(); const otherOrg = h.mkOrg(other);
  assert.deepEqual(await (await h.call('GET', goalPath(otherOrg), other.tok)).json(), { goal: '', startDate: null, weeks: null, canEdit: true });
});

test('org goal: 目標を一度も書いていない組織(goal が NULL)でも GET は goal を空文字で返す', { skip }, async () => {
  const { admin, org } = setupOrg();
  h.db.prepare('UPDATE orgs SET goal = NULL, goal_start_date = NULL, goal_weeks = NULL WHERE id = ?').run(org.id);
  const g = await (await h.call('GET', goalPath(org), admin.tok)).json();
  assert.equal(g.goal, '');
});

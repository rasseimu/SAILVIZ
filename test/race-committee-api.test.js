// test/race-committee-api.test.js — レースの運営の登録(020): 公開 ID・候補の検索・追加と削除・チーム全員。
// 応答にメールと内部の userId を出さないこと。合成データのみ。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, T0 } from './helpers/apiHarness.js';
import { issueAuthToken } from '../server/accountAuth.js';

const RS = T0 + 3600_000;
const state = { now: RS - 3600_000 };
let h;
before(async () => { if (!skip) h = await startApi({ authOptions: { now: () => state.now } }); });
after(async () => { if (h) await h.close(); });

let useq = 0;
const mkU = (name, { verified = true, email, kind } = {}) => {
  useq += 1;
  const u = h.accounts.createUser({ email: email ?? `com${useq}@example.test`, name: name ?? `人${useq}`, passwordHash: 'x', accountKind: kind, now: T0 });
  if (verified) h.accounts.markEmailVerified(u.id, T0);
  return { user: u, tok: issueAuthToken(h.accounts, u.id, T0).token, email: email ?? `com${useq}@example.test` };
};
const api = (method, p, u, body) => h.call(method, p, u?.tok, body);
const json = async (r, status = 200) => { assert.equal(r.status, status, `status ${r.status} ${await r.clone().text()}`); return r.json(); };
const mkRace = async (u, over = {}) => json(await api('POST', '/api/races', u, { name: '合成の大会', startsAt: RS, visibility: 'public', ...over }), 201);
// 応答の文字列のどこにも、メールと内部の userId が無いこと。
const clean = (body) => {
  const s = JSON.stringify(body);
  assert.ok(!s.includes('@'), `メールが混じっている: ${s}`);
  assert.ok(!/u_[0-9a-f]{10}/.test(s), `userId が混じっている: ${s}`);
  return body;
};
const list = async (u, id) => clean(await json(await api('GET', `/api/races/${id}/committee`, u)));
// 検索の言葉(名前・ID・メール)は、配信基盤のログに残らないように、URL でなく本文で送る。
const searchReq = (u, id, q) => api('POST', `/api/races/${id}/committee/search`, u, { q });
const search = async (u, id, q) => clean(await json(await searchReq(u, id, q))).candidates;
const me = async (u) => (await json(await api('GET', '/api/me', u))).user;
const add = (u, id, publicId) => api('POST', `/api/races/${id}/committee`, u, { publicId });
const team = async (u, id, on) => clean(await json(await api('PUT', `/api/races/${id}/committee/team`, u, { on })));

test('公開 ID は 8 桁(先頭は 1〜9)で、自分の情報に出て、変わらない', { skip }, async () => {
  const u = mkU('公開ID');
  const first = (await me(u)).publicId;
  assert.match(first, /^[1-9]\d{7}$/);
  assert.equal((await me(u)).publicId, first);
  const other = (await me(mkU('公開ID2'))).publicId;
  assert.notEqual(other, first);
  // 重なったら作り直す
  const v = mkU('公開ID3');
  const rand = [first, first, '87654321'];
  const repo = h.accounts;
  assert.equal(repo.ensurePublicId(v.user.id, () => Number(rand.shift() ?? '87654321')), '87654321');
});

test('検索: 名前の部分一致は同じチームだけ。ID かメールの全部一致は誰でも。表記のゆれは吸収する', { skip }, async () => {
  state.now = RS - 3600_000;
  const creator = mkU('作った人');
  const player = mkU('癸木 花子', { kind: 'player' });
  const tanaka = mkU('田中 誠', { kind: 'coach' });
  const nakamura = mkU('中村 翔', { email: 'Nakamura@Example.test' });
  const same = mkU('鈴木 一郎', { kind: 'ob' });
  h.mkOrg(creator, player, tanaka, same);
  const race = await mkRace(creator, { visibility: 'org' });
  const pid = (await me(nakamura)).publicId;

  assert.deepEqual(await search(creator, race.id, ''), []);
  assert.deepEqual(await search(creator, race.id, '   '), []);
  assert.deepEqual((await search(creator, race.id, '癸木花子')).map((c) => [c.name, c.relation, c.role]), [['癸木 花子', 'team', 'player']]);
  assert.deepEqual((await search(creator, race.id, ' 田 中')).map((c) => [c.name, c.role]), [['田中 誠', 'coach']]);
  assert.deepEqual((await search(creator, race.id, '中村')), [], 'ほかのチームは名前では出ない');
  assert.deepEqual((await search(creator, race.id, pid)).map((c) => [c.name, c.relation, c.publicId]), [['中村 翔', 'other', pid]]);
  assert.equal((await search(creator, race.id, ` ${pid.slice(0, 4)} ${pid.slice(4)} `)).length, 1, '空白を除く');
  assert.equal((await search(creator, race.id, pid.replace(/\d/g, (d) => String.fromCharCode(0xff10 + Number(d))))).length, 1, '全角の数字');
  assert.equal((await search(creator, race.id, pid.slice(0, 7))).length, 0, 'ID は全部一致だけ');
  assert.deepEqual((await search(creator, race.id, 'nakamura@example.test')).map((c) => c.name), ['中村 翔']);
  assert.equal((await search(creator, race.id, 'nakamura@example')).length, 0, 'メールは全部一致だけ');
  const one = await search(creator, race.id, '癸木');
  assert.deepEqual(Object.keys(one[0]).sort(), ['name', 'publicId', 'relation', 'role']);
  assert.match(one[0].publicId, /^[1-9]\d{7}$/);
});

test('検索: 未確認のメールでは見つからない(他人のアドレスで登録した人を足さないように)', { skip }, async () => {
  const creator = mkU('作った人2');
  const fake = mkU('なりすまし', { verified: false, email: 'victim@example.test' });
  const race = await mkRace(creator);
  assert.deepEqual(await search(creator, race.id, 'victim@example.test'), []);
  h.accounts.markEmailVerified(fake.user.id, T0);
  assert.equal((await search(creator, race.id, 'victim@example.test')).length, 1);
});

test('検索: 作った人・もう入っている人・退会した人・ブロックした人とされた人は出ない。最大 20 件', { skip }, async () => {
  state.now = RS - 3600_000;
  const creator = mkU('探す 作成者');
  const [inside, gone, iBlock, blocksMe, ok] = ['中', '退', '相手', '自分', '可'].map((x) => mkU(`探す ${x}`));
  const many = Array.from({ length: 25 }, (_, i) => mkU(`大勢${i}`));
  h.mkOrg(creator, inside, gone, iBlock, blocksMe, ok, ...many);
  const race = await mkRace(creator, { visibility: 'org' });
  const ids = async (u) => (await me(u)).publicId;
  await json(await add(creator, race.id, await ids(inside)), 201);
  const goneId = await ids(gone);
  h.accounts.markUserDeleted(gone.user.id, T0);
  h.blocks.add(creator.user.id, iBlock.user.id, T0);
  h.blocks.add(blocksMe.user.id, creator.user.id, T0);
  assert.deepEqual((await search(creator, race.id, '探す')).map((c) => c.name), ['探す 可']);
  for (const u of [iBlock, blocksMe]) assert.deepEqual(await search(creator, race.id, await ids(u)), []);
  assert.deepEqual(await search(creator, race.id, goneId), []);
  assert.equal((await search(creator, race.id, '大勢')).length, 20);
  for (const [u, pid] of [[iBlock, await ids(iBlock)], [blocksMe, await ids(blocksMe)], [gone, goneId], [creator, await ids(creator)]]) {
    assert.equal((await add(creator, race.id, pid)).status, 404, u.user.name);
  }
});

test('追加と削除: 201、もう入っていれば 200。候補に出ない ID は 404。組織の外の人も ID が合えば足せる', { skip }, async () => {
  state.now = RS - 3600_000;
  const creator = mkU('作成');
  const mate = mkU('仲間', { kind: 'player' });
  const outside = mkU('外の人');
  h.mkOrg(creator, mate);
  const race = await mkRace(creator, { visibility: 'org' });
  assert.deepEqual(await list(creator, race.id), { members: [], hasTeam: true, teamAll: false });
  const mateId = (await me(mate)).publicId;
  const outId = (await me(outside)).publicId;
  const a = clean(await json(await add(creator, race.id, mateId), 201));
  assert.deepEqual(a, { members: [{ publicId: mateId, name: '仲間', relation: 'team', role: 'player' }], hasTeam: true, teamAll: true });
  assert.equal((await add(creator, race.id, mateId)).status, 200);
  const b = clean(await json(await add(creator, race.id, outId), 201));
  assert.deepEqual(b.members.map((m) => [m.name, m.relation]), [['仲間', 'team'], ['外の人', 'other']]);
  assert.equal('role' in b.members[1], false, 'ほかのチームの人の役割は出さない');
  for (const bad of ['00000000', '1234', 'abcdefgh', '']) assert.equal((await add(creator, race.id, bad)).status, 404, bad);
  assert.equal((await api('POST', `/api/races/${race.id}/committee`, creator, {})).status, 422);
  const c = clean(await json(await api('DELETE', `/api/races/${race.id}/committee/${outId}`, creator)));
  assert.deepEqual(c.members.map((m) => m.publicId), [mateId]);
  assert.equal((await api('DELETE', `/api/races/${race.id}/committee/${outId}`, creator)).status, 200, '無い人を消しても同じ形');
});

test('組織の無いレースは hasTeam が false で、「チーム全員」は何もしない', { skip }, async () => {
  const creator = mkU('無所属');
  const race = await mkRace(creator);
  assert.deepEqual(await list(creator, race.id), { members: [], hasTeam: false, teamAll: false });
  assert.deepEqual(await team(creator, race.id, true), { members: [], hasTeam: false, teamAll: false });
});

test('チーム全員: 今の部員のうち入っていない人を足し、戻すと足した分だけ消える(手で入れた人は残る)', { skip }, async () => {
  state.now = RS - 3600_000;
  const creator = mkU('長');
  const [m1, m2, m3] = [mkU('部員1'), mkU('部員2'), mkU('部員3')];
  const blocked = mkU('ブロックされる部員');
  h.mkOrg(creator, m1, m2, m3, blocked);
  h.blocks.add(creator.user.id, blocked.user.id, T0);
  const race = await mkRace(creator, { visibility: 'org' });
  await json(await add(creator, race.id, (await me(m2)).publicId), 201);
  const on = await team(creator, race.id, true);
  assert.equal(on.teamAll, true);
  assert.deepEqual(on.members.map((m) => m.name).sort(), ['部員1', '部員2', '部員3'], 'ブロックした人は足さない・作った人は入れない');
  const off = await team(creator, race.id, false);
  assert.deepEqual([off.teamAll, off.members.map((m) => m.name)], [false, ['部員2']]);
  assert.equal((await api('PUT', `/api/races/${race.id}/committee/team`, creator, {})).status, 422);
});

test('検索と追加は 1 人 1 分に 30 回まで(超えたら 429)。空の検索は数えない', { skip }, async () => {
  const creator = mkU('連打');
  const race = await mkRace(creator);
  const other = mkU('別の人');
  for (let i = 0; i < 50; i++) await search(creator, race.id, '');
  for (let i = 0; i < 30; i++) assert.equal((await searchReq(creator, race.id, 'x')).status, 200, `${i}`);
  const r = await searchReq(creator, race.id, 'x');
  assert.equal(r.status, 429);
  assert.equal((await r.json()).error.code, 'rate_limited');
  assert.equal((await searchReq(other, race.id, 'x')).status, 403);
  state.now += 61_000;
  assert.equal((await searchReq(creator, race.id, 'x')).status, 200);
  for (let i = 0; i < 30; i++) await add(creator, race.id, '11111111');
  assert.equal((await add(creator, race.id, '11111111')).status, 429);
});

test('検索は POST だけ。URL の q は受けない。q が無い・文字列でないときは 422', { skip }, async () => {
  const creator = mkU('本文で探す');
  const race = await mkRace(creator);
  assert.equal((await api('GET', `/api/races/${race.id}/committee/search?q=x`, creator)).status, 404);
  for (const body of [{}, { q: 1 }, { q: ['x'] }, null]) {
    assert.equal((await api('POST', `/api/races/${race.id}/committee/search`, creator, body)).status, 422, JSON.stringify(body));
  }
});

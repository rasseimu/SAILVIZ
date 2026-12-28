// test/race-ops-api.test.js — レース運営(020)の状態の API: 読み書き・版の競合・運営でない人への見せ方・権限・予定の開始の繰り上げ。合成データのみ。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, T0 } from './helpers/apiHarness.js';
import { issueAuthToken } from '../server/accountAuth.js';

const RS = T0 + 3600_000;
const MIN = 60_000;
const HOUR = 3600_000;
const state = { now: RS - HOUR };
let h;
before(async () => { if (!skip) h = await startApi({ authOptions: { now: () => state.now } }); });
after(async () => { if (h) await h.close(); });

let useq = 0;
const mkU = (name) => {
  useq += 1;
  const u = h.accounts.createUser({ email: `ops${useq}@example.test`, name: name ?? `運営テスト${useq}`, passwordHash: 'x', now: T0 });
  h.accounts.markEmailVerified(u.id, T0);
  return { user: u, tok: issueAuthToken(h.accounts, u.id, T0).token };
};
const api = (method, p, u, body) => h.call(method, p, u?.tok, body);
const json = async (r, status = 200) => { assert.equal(r.status, status, `status ${r.status} ${await r.clone().text()}`); return r.json(); };
const mkRace = async (u, over = {}) => json(await api('POST', '/api/races', u, { name: '合成の大会', startsAt: RS, visibility: 'public', ...over }), 201);
const join = async (u, raceId) => { state.now += 1; return json(await api('POST', `/api/races/${raceId}/entries`, u, { boatNo: '1' }), 201); };
const detail = async (u, raceId) => json(await api('GET', `/api/races/${raceId}`, u));
const getOps = async (u, raceId) => json(await api('GET', `/api/races/${raceId}/ops`, u));
const putOps = (u, raceId, baseVersion, s) => api('PUT', `/api/races/${raceId}/ops`, u, { baseVersion, state: s });
const commit = (raceId, u, source = 'manual') => h.races.addCommittee(raceId, u.user.id, source, state.now);
const shore = (over = {}) => ({ phase: 'shore', n: 1, ...over });

test('状態は版を数えて保存し、読める人はだれでも取れる(運営でない人には記録と記号を出さない)', { skip }, async () => {
  state.now = RS - HOUR;
  const [a, b] = [mkU(), mkU()];
  const race = await mkRace(a);
  const re = (await join(b, race.id)).id;
  assert.deepEqual(await getOps(b, race.id), { now: state.now, version: 0, state: null });

  const s1 = shore({ marked: [re], log: [{ t: state.now, text: 'D旗を揚げる', sound: '音1回' }], races: [{ n: 1, startsAt: 1, goalAt: 2, codes: { [re]: 'UFD' } }] });
  const r = await json(await putOps(a, race.id, 0, s1));
  assert.equal(r.version, 1);
  assert.equal(r.now, state.now);
  assert.deepEqual(r.state.marked, [re]);
  assert.equal(r.state.config.leadS, 60);
  assert.deepEqual(await getOps(a, race.id), r);

  const seen = await getOps(b, race.id);
  assert.equal(seen.version, 1);
  assert.equal(seen.state.phase, 'shore');
  for (const k of ['log', 'marked', 'barred']) assert.equal(k in seen.state, false, k);
  assert.equal('codes' in seen.state.races[0], false);

  const da = await detail(a, race.id);
  assert.deepEqual([da.isCreator, da.canOperate, da.canManage], [true, true, true]);
  assert.deepEqual(da.ops, { version: 1, state: r.state });
  const db = await detail(b, race.id);
  assert.deepEqual([db.isCreator, db.canOperate, db.canManage], [false, false, false]);
  assert.deepEqual(db.ops, { version: 1, state: seen.state });
  assert.equal((await detail(a, (await mkRace(a)).id)).ops, null);
});

test('版が違えば 409 で今の状態を返し、同じ内容の再送は 200 で今の版', { skip }, async () => {
  state.now = RS - HOUR;
  const a = mkU();
  const race = await mkRace(a);
  await json(await putOps(a, race.id, 0, shore()));
  const second = await json(await putOps(a, race.id, 1, shore({ n: 2 })));
  assert.equal(second.version, 2);

  const stale = await putOps(a, race.id, 1, shore({ n: 3 }));
  const body = await json(stale, 409);
  assert.equal(body.error.code, 'conflict');
  assert.deepEqual([body.version, body.state.n, body.now], [2, 2, state.now]);
  assert.equal((await putOps(a, race.id, 0, shore({ n: 3 }))).status, 409);

  // 応答が届かなかった再送: 版が 1 つ前で、中身が保存済みと同じ
  const again = await json(await putOps(a, race.id, 1, shore({ n: 2 })));
  assert.deepEqual([again.version, again.state.n], [2, 2]);
  assert.equal((await putOps(a, race.id, 0, shore({ n: 2 }))).status, 409, '2 つ前の版は再送とみなさない');
  assert.equal((await getOps(a, race.id)).version, 2);
});

test('状態の形が違えば 422、大きすぎれば 413。保存は変わらない', { skip }, async () => {
  state.now = RS - HOUR;
  const a = mkU();
  const race = await mkRace(a);
  for (const s of [null, 'x', { phase: 'nope', n: 1 }, shore({ n: 0 })]) assert.equal((await putOps(a, race.id, 0, s)).status, 422, JSON.stringify(s));
  assert.equal((await api('PUT', `/api/races/${race.id}/ops`, a, { state: shore() })).status, 422, 'baseVersion が要る');
  assert.equal((await api('PUT', `/api/races/${race.id}/ops`, a, { baseVersion: 0.5, state: shore() })).status, 422);
  assert.equal((await putOps(a, race.id, 0, shore({ pad: 'x'.repeat(65 * 1024) }))).status, 413);
  assert.equal((await getOps(a, race.id)).version, 0);
});

test('running にすると、予定の開始が先のレースは今の時刻に早まる(選手の位置を受け取れる)', { skip }, async () => {
  state.now = RS - HOUR;
  const [a, b] = [mkU(), mkU()];
  const race = await mkRace(a);
  await join(b, race.id);
  await json(await putOps(a, race.id, 0, shore({ phase: 'shoreD' })));
  assert.equal((await detail(a, race.id)).startsAt, RS, 'shoreD では変えない');
  const startAt = state.now + 6 * MIN;
  await json(await putOps(a, race.id, 1, shore({ phase: 'running', startAt })));
  const d = await detail(a, race.id);
  assert.deepEqual([d.startsAt, d.status], [state.now, 'live']);
  const live = await api('POST', `/api/races/${race.id}/live`, b, { points: [{ t: state.now, lat: 35, lon: 139, speed: 1 }] });
  assert.equal(live.status, 204);
  // すでに始まっていれば変えない
  state.now += MIN;
  await json(await putOps(a, race.id, 2, shore({ phase: 'running', startAt })));
  assert.equal((await detail(a, race.id)).startsAt, state.now - MIN);
});

test('終わったレースは 409 race_ended。同じ内容の再送だけは 200', { skip }, async () => {
  state.now = RS + MIN;
  const a = mkU();
  const race = await mkRace(a);
  await json(await putOps(a, race.id, 0, shore({ phase: 'water' })));
  await json(await api('POST', `/api/races/${race.id}/end`, a));
  const r = await putOps(a, race.id, 1, shore({ phase: 'done' }));
  assert.equal((await json(r, 409)).error.code, 'race_ended');
  assert.equal((await putOps(a, race.id, 0, shore({ phase: 'water' }))).status, 200, '再送');
  assert.equal((await getOps(a, race.id)).version, 1);
});

test('運営の人は組織限定のレースも読め、一覧に出る。状態・区切り・終了はできるが、編集・削除・結果の手入力はできない', { skip }, async () => {
  state.now = RS + MIN;
  const [a, member, outsider] = [mkU(), mkU(), mkU()];
  h.mkOrg(a, member);
  const race = await mkRace(a, { visibility: 'org' });
  assert.equal((await api('GET', `/api/races/${race.id}`, outsider)).status, 404);
  assert.equal((await putOps(member, race.id, 0, shore())).status, 403, '部員でも運営でなければ 403');
  commit(race.id, outsider);
  const d = await detail(outsider, race.id);
  assert.deepEqual([d.isCreator, d.canOperate, d.canManage], [false, true, false]);
  const list = await json(await api('GET', '/api/races?status=all', outsider));
  assert.ok(list.races.some((x) => x.id === race.id));
  await json(await putOps(outsider, race.id, 0, shore()));
  const entry = await join(a, race.id);
  const round = { startsAt: RS, goalAt: RS + 10 * MIN, finishLine: [[35, 139], [35.001, 139]] };
  const rounds = await json(await api('PUT', `/api/races/${race.id}/rounds`, outsider, { rounds: [round] }));
  await json(await api('PUT', `/api/races/${race.id}/discards`, outsider, { discards: 1 }));
  await json(await api('PUT', `/api/races/${race.id}/rounds/${rounds.rounds[0].id}/results/${entry.id}`, outsider, { code: 'DSQ' }));
  for (const [method, p, body] of [
    ['PATCH', `/api/races/${race.id}`, { name: 'x' }], ['DELETE', `/api/races/${race.id}`],
    ['PUT', `/api/races/${race.id}/entries/${entry.id}/finish`, { finishedMs: null }],
    ['POST', `/api/races/${race.id}/penalties`, { entryId: entry.id, kind: 'other' }],
    ['DELETE', `/api/races/${race.id}/penalties/zzz`],
    ['GET', `/api/races/${race.id}/committee`], ['POST', `/api/races/${race.id}/committee/search`, { q: 'a' }],
    ['POST', `/api/races/${race.id}/committee`, { publicId: '12345678' }], ['PUT', `/api/races/${race.id}/committee/team`, { on: true }],
  ]) assert.equal((await api(method, p, outsider, body)).status, 403, `${method} ${p}`);
  state.now += MIN;
  await json(await api('POST', `/api/races/${race.id}/end`, outsider));
});

test('運営が部員から外れても手で足した人は残り、「チーム全員」で入った人は外れる。作った人をブロックした運営には見えない', { skip }, async () => {
  state.now = RS - HOUR;
  const [a, team, manual, blocker] = [mkU(), mkU(), mkU(), mkU()];
  const org = h.mkOrg(a, team, manual);
  const race = await mkRace(a, { visibility: 'org' });
  commit(race.id, team, 'team');
  commit(race.id, manual, 'manual');
  commit(race.id, blocker, 'manual');
  h.accounts.unlinkMember(org.id, team.user.id);
  h.accounts.unlinkMember(org.id, manual.user.id);
  assert.equal((await api('GET', `/api/races/${race.id}`, team)).status, 404);
  assert.equal((await api('GET', `/api/races/${race.id}`, manual)).status, 200);
  assert.equal((await api('GET', `/api/races/${race.id}`, blocker)).status, 200);
  await json(await api('POST', '/api/blocks', blocker, { targetType: 'race', targetId: race.id }), 201);
  assert.equal((await api('GET', `/api/races/${race.id}`, blocker)).status, 404);
  assert.equal((await api('PUT', `/api/races/${race.id}/ops`, blocker, { baseVersion: 0, state: shore() })).status, 404);
});

test('レースを消すと運営の状態と登録も消え、退会すると本人の登録と公開 ID が消える', { skip }, async () => {
  state.now = RS - HOUR;
  const [a, b] = [mkU(), mkU()];
  const race = await mkRace(a);
  commit(race.id, b);
  await json(await putOps(a, race.id, 0, shore()));
  const n = (sql, ...args) => h.db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get(...args).n;
  assert.equal(n('race_ops WHERE race_id = ?', race.id), 1);
  assert.equal(n('race_committee WHERE race_id = ?', race.id), 1);
  assert.equal((await api('DELETE', `/api/races/${race.id}`, a)).status, 204);
  assert.equal(n('race_ops WHERE race_id = ?', race.id), 0);
  assert.equal(n('race_committee WHERE race_id = ?', race.id), 0);

  const race2 = await mkRace(a);
  commit(race2.id, b);
  const pid = h.accounts.ensurePublicId(b.user.id);
  h.accounts.withTx(() => h.accounts.eraseUserData({ userId: b.user.id, now: state.now }));
  assert.equal(n('race_committee WHERE user_id = ?', b.user.id), 0);
  assert.equal(h.accounts.getUser(b.user.id).public_id, null);
  assert.equal(h.accounts.getUserByPublicId(pid), null);
});

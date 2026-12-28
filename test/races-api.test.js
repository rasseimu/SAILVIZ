// test/races-api.test.js — レース API(/api/races。016): 作成・一覧・参加・位置・航跡・結果・ペナルティ・動画と、読める人・管理できる人の規則。合成データのみ。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { startApi, skip, T0 } from './helpers/apiHarness.js';
import { issueAuthToken } from '../server/accountAuth.js';
import { path, circle, round7 } from './helpers/raceTracks.js';

const RS = T0 + 3600_000; // レースの開始(2026-10-26 10:00 JST)
const MIN = 60_000;
const HOUR = 3600_000;
const state = { now: RS + 10 * MIN };
const R2 = { accountId: 'acc', bucket: 'bkt', accessKeyId: 'AK', secretAccessKey: 'SK' };
const DRIVE_BYTES = Buffer.from(Array.from({ length: 300 }, (_, i) => i % 256));
const CREW_SECRET = '秘密の乗員';
const ACCOUNT_SECRET = '秘密 太郎';
let h;
before(async () => {
  if (skip) return;
  const driveFetch = async (url, init = {}) => {
    if (new URL(url).host === 'oauth2.googleapis.com') return new Response(JSON.stringify({ access_token: 'T', expires_in: 3600 }));
    return new Response(DRIVE_BYTES, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '300', 'accept-ranges': 'bytes' } });
  };
  h = await startApi({
    authOptions: { now: () => state.now },
    r2: { ...R2, fetch: async () => new Response('', { status: 500 }) },
    drive: { clientId: 'c', clientSecret: 's', refreshToken: 'r', fetch: driveFetch },
  });
});
after(async () => { if (h) await h.close(); });

let useq = 0;
// この時計(2026 年)で有効なトークンのユーザー。name を渡すと、アカウント名にする。
const mkU = (name) => {
  useq += 1;
  const u = h.accounts.createUser({ email: `race${useq}@example.test`, name: name ?? `選手${useq}`, passwordHash: 'x', now: T0 });
  h.accounts.markEmailVerified(u.id, T0);
  return { user: u, tok: issueAuthToken(h.accounts, u.id, T0).token };
};
const orgH = (org) => ({ 'x-sailviz-org': org.id });
const api = (method, p, u, body, headers) => h.call(method, p, u?.tok, body, headers);
const json = async (r, status) => { assert.equal(r.status, status, `status ${r.status}`); return r.json(); };
const reset = () => { state.now = RS + 10 * MIN; };

let rseq = 0;
// レースを作る。既定は全体公開・開始 10 分前に始まった(live)。
async function mkRace(u, over = {}, headers) {
  rseq += 1;
  const body = { name: `テストレース${rseq}`, startsAt: RS, visibility: 'public', ...over };
  return json(await api('POST', '/api/races', u, body, headers), 201);
}
// 参加の順を決めるため、参加のたびに時計を 1 ms 進める。
const join = async (u, raceId, over = {}) => {
  state.now += 1;
  return json(await api('POST', `/api/races/${raceId}/entries`, u, { boatNo: '1234', ...over }), 201);
};
const detail = async (u, raceId, headers) => json(await api('GET', `/api/races/${raceId}`, u, undefined, headers), 200);
const results = async (u, raceId) => json(await api('GET', `/api/races/${raceId}/results`, u), 200);
const leaked = (obj, secrets) => secrets.filter((s) => JSON.stringify(obj).includes(s));

// ---- 記録(確定まで) ----
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const csvOf = (pts) => ['time,latitude,longitude,speed,horizontalaccuracy', ...pts.map((p) => `${p.t},${p.lat.toFixed(7)},${p.lon.toFixed(7)},3,4.8`)].join('\n') + '\n';
async function startSession(u, startedMs, extra = {}) {
  const id = randomUUID();
  const r = await api('POST', '/api/sessions', u, {
    id, kind: 'practice', boatNo: '4321', crew: [{ role: 'helm', userId: u.user.id, name: CREW_SECRET }], startedMs,
    device: { platform: 'ios', osVersion: '27.0', app: '1.0.0' }, ...extra,
  });
  assert.equal(r.status, 200, await r.clone().text());
  return id;
}
async function finalizeSession(u, id, pts) {
  const csv = csvOf(pts);
  assert.equal((await api('PUT', `/api/sessions/${id}/chunks/0`, u, csv, { 'x-chunk-sha256': sha(csv) })).status, 200);
  const r = await api('POST', `/api/sessions/${id}/finalize`, u, { endedMs: pts[pts.length - 1].t, chunkCount: 1 });
  assert.equal(r.status, 200, await r.clone().text());
}
const recordSession = async (u, pts, extra) => { const id = await startSession(u, pts[0].t, extra); await finalizeSession(u, id, pts); return id; };
const attach = (u, raceId, sessionId) => api('PATCH', `/api/races/${raceId}/entries/me`, u, { sessionId });
const sessionVisibility = (id) => h.db.prepare('SELECT visibility FROM rec_sessions WHERE id = ?').get(id).visibility;

// レースの航跡: 開始の 2 分前から。スタート前に 1 周、レース中(開始 + 30 秒)に 1 周、フィニッシュの線(開始 + 115.5 秒)のあとに 1 周。
const LEGS = [circle(25), { secs: 95 }, { secs: 30 }, circle(25), { secs: 60 }, { secs: 5 }, circle(25), { secs: 20 }];
const racePath = () => round7(path(LEGS, { t0: RS - 120_000 }));
const finishLineOf = (pts) => { // pts[235](開始 + 115 秒)と次の点の真ん中を通る南北の線
  const a = pts[235]; const b = pts[236]; const lon = (a.lon + b.lon) / 2;
  return [[a.lat + 0.0005, lon], [a.lat - 0.0005, lon]];
};
const FINISH_MS = RS + 115_500;

// ---- 作る・読める ----

test('POST /api/races: 201 で詳細の形。作成者は canManage。主催組織は表示中の組織', { skip }, async () => {
  reset();
  const a = mkU(); const b = mkU();
  const org = h.mkOrg(a, b);
  const r = await api('POST', '/api/races', a, {
    name: ' 秋の練習レース #4 ', startsAt: RS, venue: '江の島沖', venueLat: 35.3, venueLon: 139.48, className: '470級', visibility: 'public',
  }, orgH(org));
  assert.equal(r.status, 201);
  const body = await r.json();
  assert.match(body.id, /^rc_[0-9a-f]{24}$/);
  assert.deepEqual({ ...body, id: undefined }, {
    id: undefined, name: '秋の練習レース #4', startsAt: RS, endedAt: null, status: 'live', venue: '江の島沖', venueLat: 35.3, venueLon: 139.48,
    className: '470級', visibility: 'public', entryCount: 0, joined: false, course: null, finishLine: null, canManage: true, myEntryId: null, entries: [],
    isCreator: true, canOperate: true, ops: null, // レース運営(020)
  });
  const row = h.db.prepare('SELECT * FROM races WHERE id = ?').get(body.id);
  assert.equal(row.org_id, org.id); assert.equal(row.created_by_user_id, a.user.id);
  // 作成者以外(部員)が読むと canManage は false(主催組織の管理者ではない)
  assert.equal((await detail(b, body.id)).canManage, false);

  // 組織限定は所属組織が要る。組織に入っていない人は 422、全体公開なら組織なしで作れる
  const c = mkU();
  const noOrg = await api('POST', '/api/races', c, { name: 'x', startsAt: RS, visibility: 'org' });
  assert.equal(noOrg.status, 422);
  assert.equal((await noOrg.json()).error.code, 'org_required');
  const pub = await mkRace(c);
  assert.equal(h.db.prepare('SELECT org_id FROM races WHERE id = ?').get(pub.id).org_id, null);
  const orgRace = await mkRace(a, { visibility: 'org' }, orgH(org));
  assert.equal(h.db.prepare('SELECT org_id FROM races WHERE id = ?').get(orgRace.id).org_id, org.id);
});

test('POST /api/races: 入力が不正なら 422 で何も作らない。未ログイン・共有ログインは 401、所属外の組織ヘッダは 403', { skip }, async () => {
  const a = mkU(); const other = mkU();
  const orgOfOther = h.mkOrg(other);
  const n = () => Number(h.db.prepare('SELECT COUNT(*) AS n FROM races').get().n);
  const before = n();
  for (const b of [{}, { name: '', startsAt: RS, visibility: 'public' }, { name: 'x', visibility: 'public' }, { name: 'x', startsAt: RS },
    { name: 'x', startsAt: RS, visibility: 'private' }, { name: 'x', startsAt: RS, visibility: 'public', finishLine: [[1, 2], [1, 2]] },
    { name: 'x', startsAt: RS, visibility: 'public', venueLat: 35 }]) {
    assert.equal((await api('POST', '/api/races', a, b)).status, 422, JSON.stringify(b));
  }
  assert.equal(n(), before);
  const ok = { name: 'x', startsAt: RS, visibility: 'public' };
  assert.equal((await api('POST', '/api/races', null, ok)).status, 401);
  assert.equal((await h.call('POST', '/api/races', 'shared-secret', ok)).status, 401);
  assert.equal((await api('POST', '/api/races', a, ok, orgH(orgOfOther))).status, 403);
  assert.equal(n(), before);
});

test('読める人: 全体公開はログインした全員、組織限定はその組織の部員だけ。読めないレースは無いレースと同じ 404(一覧にも出ない)', { skip }, async () => {
  reset();
  const a = mkU(); const b = mkU(); const c = mkU(); const d = mkU();
  const org = h.mkOrg(a, b);
  const org2 = h.mkOrg(d);
  const pub = await mkRace(a);
  const priv = await mkRace(a, { name: 'ZZ限定', visibility: 'org' }, orgH(org));
  assert.equal((await api('GET', `/api/races/${pub.id}`, null)).status, 401);
  for (const u of [a, b, c, d]) assert.equal((await api('GET', `/api/races/${pub.id}`, u)).status, 200);
  assert.equal((await api('GET', `/api/races/${priv.id}`, b)).status, 200);
  const hidden = await api('GET', `/api/races/${priv.id}`, c);
  const missing = await api('GET', '/api/races/rc_nothing', c);
  assert.equal(hidden.status, 404); assert.equal(missing.status, 404);
  assert.deepEqual(await hidden.json(), await missing.json());
  assert.equal((await api('GET', `/api/races/${priv.id}`, d, undefined, orgH(org2))).status, 404); // 他の組織の部員
  assert.equal((await api('GET', `/api/races/${priv.id}`, d)).status, 404);
  // 一覧
  const ids = async (u, q = '') => (await json(await api('GET', `/api/races?q=${encodeURIComponent('ZZ限定')}${q}`, u), 200)).races.map((r) => r.id);
  assert.deepEqual(await ids(b), [priv.id]);
  assert.deepEqual(await ids(c), []);
  assert.deepEqual(await ids(d), []);
  // 読めないレースへの操作は全部 404(403 でレースの有無を教えない)
  for (const [m, p, body] of [['PATCH', '', { name: 'x' }], ['POST', '/end'], ['DELETE', ''], ['POST', '/entries', { boatNo: '1' }], ['GET', '/results'],
    ['GET', '/tracks'], ['GET', '/videos'], ['POST', '/live', { points: [{ t: RS, lat: 35, lon: 139 }] }], ['POST', '/penalties', { entryId: 'e', kind: 'other' }],
    ['PUT', '/entries/e/finish', { finishedMs: null }], ['DELETE', '/penalties/p'], ['PATCH', '/entries/me', { boatNo: '2' }], ['DELETE', '/entries/me']]) {
    assert.equal((await api(m, `/api/races/${priv.id}${p}`, c, body)).status, 404, `${m} ${p}`);
  }
});

// ---- 一覧 ----

test('GET /api/races: status ごとの並び・件数・joined・entryCount。all は live → upcoming → ended', { skip }, async () => {
  reset();
  const tag = `並び${randomUUID().slice(0, 6)}`;
  const a = mkU(); const b = mkU();
  const now = state.now;
  const mk = (suffix, startsAt) => mkRace(a, { name: `${tag}${suffix}`, startsAt });
  const upFar = await mk('upFar', now + 5 * HOUR);
  const upNear = await mk('upNear', now + HOUR);
  const liveOld = await mk('liveOld', now - 2 * HOUR);
  const liveNew = await mk('liveNew', now - 10 * MIN);
  const endedTime = await mk('endedTime', now - 14 * HOUR); // 12 時間を過ぎた
  const endedOld = await mk('endedOld', now - 20 * HOUR);
  const endedManual = await mk('endedManual', now - HOUR);
  assert.equal((await api('POST', `/api/races/${endedManual.id}/end`, a)).status, 200);
  const list = async (status, u = a) => (await json(await api('GET', `/api/races?q=${tag}&status=${status}`, u), 200)).races;
  const names = (rs) => rs.map((r) => r.name.slice(tag.length));
  assert.deepEqual(names(await list('all')), ['liveNew', 'liveOld', 'upNear', 'upFar', 'endedManual', 'endedTime', 'endedOld']);
  assert.deepEqual(names(await list('live')), ['liveNew', 'liveOld']);
  assert.deepEqual(names(await list('upcoming')), ['upNear', 'upFar']);
  assert.deepEqual(names(await list('ended')), ['endedManual', 'endedTime', 'endedOld']);
  assert.deepEqual((await list('ended')).map((r) => r.status), ['ended', 'ended', 'ended']);
  assert.equal((await api('GET', '/api/races?status=weird', a)).status, 422);
  assert.equal((await api('GET', '/api/races', null)).status, 401);
  // 1 件の形
  const one = (await list('live'))[0];
  assert.deepEqual(Object.keys(one).sort(), ['className', 'endedAt', 'entryCount', 'id', 'joined', 'name', 'startsAt', 'status', 'venue', 'venueLat', 'venueLon', 'visibility'].sort());
  // joined・entryCount
  await join(a, liveOld.id); await join(b, liveOld.id); await join(b, upNear.id); await join(a, endedOld.id);
  const asB = await list('joined', b);
  assert.deepEqual(names(asB), ['liveOld', 'upNear']);
  assert.ok(asB.every((r) => r.joined === true));
  assert.deepEqual(names(await list('joined', a)), ['liveOld', 'endedOld']);
  const all = await list('all', b);
  assert.deepEqual(all.map((r) => [r.name.slice(tag.length), r.entryCount, r.joined]), [
    ['liveNew', 0, false], ['liveOld', 2, true], ['upNear', 1, true], ['upFar', 0, false], ['endedManual', 0, false], ['endedTime', 0, false], ['endedOld', 1, false],
  ]);
  assert.ok([upFar, liveNew, endedTime].every(Boolean));
});

test('GET /api/races?q=: 名前・場所・クラスの部分一致。% と _ は文字として探す', { skip }, async () => {
  reset();
  const tag = randomUUID().slice(0, 6);
  const a = mkU();
  const r1 = await mkRace(a, { name: `${tag}100%引き` });
  const r2 = await mkRace(a, { name: `${tag}100X引き` });
  const r3 = await mkRace(a, { name: `${tag}a_b` });
  const r4 = await mkRace(a, { name: `${tag}aXb` });
  const r5 = await mkRace(a, { name: `${tag}場所違い`, venue: `${tag}西浦沖` });
  const r6 = await mkRace(a, { name: `${tag}クラス違い`, className: `${tag}スナイプ級` });
  const search = async (q) => (await json(await api('GET', `/api/races?q=${encodeURIComponent(q)}`, a), 200)).races.map((r) => r.id).sort();
  assert.deepEqual(await search(`${tag}100%`), [r1.id]);
  assert.deepEqual(await search(`${tag}a_b`), [r3.id]);
  assert.deepEqual(await search('西浦沖'), [r5.id]);
  assert.deepEqual(await search('スナイプ'), [r6.id]);
  assert.deepEqual(await search(tag), [r1.id, r2.id, r3.id, r4.id, r5.id, r6.id].sort());
  assert.deepEqual(await search(`${tag}\\`), []);
  assert.deepEqual(await search(`${tag}'; DROP TABLE races; --`), []);
  assert.ok(Number(h.db.prepare('SELECT COUNT(*) AS n FROM races').get().n) > 0);
});

// ---- 管理できる人 ----

test('編集・終了・削除・結果の手入力・ペナルティは作成者か主催組織の管理者だけ。ほかの参加者は 403', { skip }, async () => {
  reset();
  const a = mkU(); const m = mkU(); const x = mkU();
  const org = h.mkOrg(a, m); // a が管理者
  const race = await mkRace(m, { visibility: 'org' }, orgH(org)); // 作成者は部員の m
  const entryA = await join(a, race.id, { boatNo: '1' });
  const entryM = await join(m, race.id, { boatNo: '2' });
  const pen = await json(await api('POST', `/api/races/${race.id}/penalties`, m, { entryId: entryA.id, kind: 'other' }), 201);

  assert.equal((await detail(m, race.id)).canManage, true);
  assert.equal((await detail(a, race.id)).canManage, true); // 主催組織の管理者
  // 部員でも作成者でも管理者でもない部員 s はできない
  const s = mkU(); h.accounts.linkMember({ orgId: org.id, userId: s.user.id, rosterId: null, now: T0 });
  assert.equal((await detail(s, race.id)).canManage, false);
  for (const [meth, p, body] of [['PATCH', '', { name: 'ほか' }], ['POST', '/end'], ['DELETE', ''], ['POST', '/penalties', { entryId: entryA.id, kind: 'other' }],
    ['PUT', `/entries/${entryA.id}/finish`, { finishedMs: RS + 1000 }], ['DELETE', `/penalties/${pen.id}`]]) {
    const r = await api(meth, `/api/races/${race.id}${p}`, s, body);
    assert.equal(r.status, 403, `${meth} ${p}`);
    assert.equal((await r.json()).error.code, 'forbidden');
  }
  // 何も変わっていない
  assert.equal(h.db.prepare('SELECT name FROM races WHERE id = ?').get(race.id).name, race.name);
  assert.equal(h.db.prepare('SELECT cancelled_at FROM race_penalties WHERE id = ?').get(pen.id).cancelled_at, null);
  // 管理者(作成者ではない)はできる
  assert.equal((await api('PATCH', `/api/races/${race.id}`, a, { name: '管理者が直した' })).status, 200);
  assert.equal((await api('PUT', `/api/races/${race.id}/entries/${entryM.id}/finish`, a, { finishedMs: RS + 5000 })).status, 200);
  assert.equal((await api('DELETE', `/api/races/${race.id}/penalties/${pen.id}`, a)).status, 204);
  assert.equal((await api('POST', `/api/races/${race.id}/end`, a)).status, 200);
  // 全体公開のレース: 主催組織の外の人(x)は読めるが管理はできない。組織のない作成者は管理できる
  const pub = await mkRace(m, {}, orgH(org));
  assert.equal((await api('PATCH', `/api/races/${pub.id}`, x, { name: 'x' })).status, 403);
  assert.equal((await api('PATCH', `/api/races/${pub.id}`, a, { name: '管理者' })).status, 200); // 主催組織(m の表示中の組織)の管理者
  const loner = mkU();
  const pub2 = await mkRace(loner);
  assert.equal((await api('PATCH', `/api/races/${pub2.id}`, loner, { name: '自分で' })).status, 200);
  assert.equal((await api('PATCH', `/api/races/${pub2.id}`, a, { name: '他人' })).status, 403);
});

test('PATCH /api/races/:id: 送ったキーだけ変わる。公開範囲は変えられない。空の更新・不正は 422', { skip }, async () => {
  reset();
  const a = mkU();
  const race = await mkRace(a, { venue: '江の島沖', className: '470級' });
  const patch = (body) => api('PATCH', `/api/races/${race.id}`, a, body);
  const p1 = await json(await patch({ name: '新しい名前', venue: null, venueLat: 35.3, venueLon: 139.5 }), 200);
  assert.equal(p1.name, '新しい名前'); assert.equal(p1.venue, null); assert.equal(p1.className, '470級'); assert.equal(p1.venueLat, 35.3); assert.equal(p1.startsAt, RS);
  const line = [[35.3, 139.5], [35.301, 139.501]];
  assert.deepEqual((await json(await patch({ finishLine: line }), 200)).finishLine, line);
  assert.equal((await detail(a, race.id)).finishLine[1][1], 139.501);
  assert.equal((await json(await patch({ finishLine: null }), 200)).finishLine, null);
  assert.equal((await json(await patch({ startsAt: RS + 1000 }), 200)).startsAt, RS + 1000);
  assert.equal((await json(await patch({ visibility: 'public' }), 200)).visibility, 'public'); // 同じ値は何もしない
  for (const b of [{}, { visibility: 'org' }, { name: '' }, { startsAt: 'x' }, { venueLat: 35 }, { finishLine: [[1, 2]] }, [], null, { unknown: 1 }]) {
    assert.equal((await patch(b)).status, 422, JSON.stringify(b));
  }
  assert.equal(h.db.prepare('SELECT visibility FROM races WHERE id = ?').get(race.id).visibility, 'public');
});

test('POST /api/races/:id/end: live を終了にする。終了済みは何も変えず 200、始まっていないレースは 409', { skip }, async () => {
  reset();
  const a = mkU();
  const live = await mkRace(a);
  const r = await json(await api('POST', `/api/races/${live.id}/end`, a), 200);
  assert.equal(r.status, 'ended'); assert.equal(r.endedAt, state.now);
  state.now += 5 * MIN;
  assert.equal((await json(await api('POST', `/api/races/${live.id}/end`, a), 200)).endedAt, RS + 10 * MIN); // もう一度押しても終了の時刻は変わらない
  const upcoming = await mkRace(a, { startsAt: state.now + HOUR });
  const r2 = await api('POST', `/api/races/${upcoming.id}/end`, a);
  assert.equal(r2.status, 409); assert.equal((await r2.json()).error.code, 'race_not_started');
  assert.equal(h.db.prepare('SELECT ended_at FROM races WHERE id = ?').get(upcoming.id).ended_at, null);
  // 12 時間を過ぎて自然に終わったレース: 200 のまま、endedAt は入れない
  const old = await mkRace(a, { startsAt: state.now - 13 * HOUR });
  const r3 = await json(await api('POST', `/api/races/${old.id}/end`, a), 200);
  assert.equal(r3.status, 'ended'); assert.equal(r3.endedAt, null);
  reset();
});

test('DELETE /api/races/:id: 参加・位置の点・ペナルティ・共有した動画の紐付けも消え、記録と動画そのものは残る。以後は 404', { skip }, async () => {
  reset();
  const a = mkU(); const p = mkU();
  const race = await mkRace(a);
  const keep = await mkRace(a);
  const e = await join(p, race.id); await join(p, keep.id);
  const sid = await recordSession(p, racePath());
  h.races.insertLive(e.id, [{ t: RS + 1, lat: 35, lon: 139, speed: null }]);
  await json(await api('POST', `/api/races/${race.id}/penalties`, a, { entryId: e.id, kind: 'other' }), 201);
  const org = h.mkOrg(p);
  const v = h.videos.create({
    id: `rvd_${randomUUID()}`, orgId: org.id, practiceDate: '2026-10-26', uploaderUserId: p.user.id, originalName: 'a.mov', recordedAt: RS, durationS: 10, sizeBytes: 100,
    storage: 'r2', r2Key: 'videos/k', status: 'ready', createdAt: 0,
  });
  await json(await api('POST', `/api/races/${race.id}/videos`, p, { videoId: v.id }), 201);
  const count = (t, col, id) => Number(h.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${col} = ?`).get(id).n);
  assert.equal((await api('DELETE', `/api/races/${race.id}`, p)).status, 403);
  assert.equal((await api('DELETE', `/api/races/${race.id}`, a)).status, 204);
  assert.equal((await api('GET', `/api/races/${race.id}`, a)).status, 404);
  assert.equal((await api('DELETE', `/api/races/${race.id}`, a)).status, 404);
  for (const [t, col] of [['race_entries', 'race_id'], ['race_penalties', 'race_id'], ['race_videos', 'race_id']]) assert.equal(count(t, col, race.id), 0, t);
  assert.equal(count('race_live_points', 'entry_id', e.id), 0);
  assert.equal(count('rec_sessions', 'id', sid), 1);
  assert.equal(count('videos', 'id', v.id), 1);
  assert.equal(count('race_entries', 'race_id', keep.id), 1); // ほかのレースの参加は残る
});

test('DELETE /api/races/:id: 公開範囲が org でも public でも、作成者(部員)が 204 で消せる。作成者でも管理者でもない人は 403 で何も消えない', { skip }, async () => {
  reset();
  const a = mkU(); const m = mkU(); const s = mkU(); const out = mkU();
  const org = h.mkOrg(a, m, s); // a が管理者、m と s は部員
  const exists = (id) => Number(h.db.prepare('SELECT COUNT(*) AS n FROM races WHERE id = ?').get(id).n);
  const cases = [
    ['org', await mkRace(m, { visibility: 'org' }, orgH(org))],
    ['public(組織つき)', await mkRace(m, { visibility: 'public' }, orgH(org))],
    ['public(組織なし)', await mkRace(out, { visibility: 'public' })],
  ];
  assert.equal(h.db.prepare('SELECT org_id FROM races WHERE id = ?').get(cases[1][1].id).org_id, org.id);
  assert.equal(h.db.prepare('SELECT org_id FROM races WHERE id = ?').get(cases[2][1].id).org_id, null);
  for (const [label, race] of cases) {
    const creator = label === 'public(組織なし)' ? out : m;
    // 読めるが作成者でも管理者でもない人(部員の s・組織の外の out/s)は 403。作成者以外が組織つきの全体公開を読めるのも同じ
    const others = label === 'public(組織なし)' ? [s, m] : (label === 'org' ? [s] : [s, out]);
    for (const o of others) {
      const r = await api('DELETE', `/api/races/${race.id}`, o);
      assert.equal(r.status, 403, `${label} ${o.user.id}`);
      assert.equal((await r.json()).error.code, 'forbidden');
      assert.equal(exists(race.id), 1, label);
    }
    assert.equal((await api('DELETE', `/api/races/${race.id}`, creator)).status, 204, label);
    assert.equal(exists(race.id), 0, label);
    assert.equal((await api('GET', `/api/races/${race.id}`, creator)).status, 404, label);
  }
  // 組織の外の人は、org のレースを読めないので 404(存在を明かさない)
  const hidden = await mkRace(m, { visibility: 'org' }, orgH(org));
  assert.equal((await api('DELETE', `/api/races/${hidden.id}`, out)).status, 404);
  assert.equal(exists(hidden.id), 1);
});

// ---- 参加 ----

test('参加: 201 で自分の参加の形。再送は更新(同じ参加)。表示名は未設定=アカウント名、空=出さない', { skip }, async () => {
  reset();
  const a = mkU(); const p = mkU(ACCOUNT_SECRET); const q = mkU();
  const race = await mkRace(a);
  const e = await json(await api('POST', `/api/races/${race.id}/entries`, p, { boatNo: ' 1234 ', displayName: 'S.K' }), 201);
  assert.deepEqual({ ...e, id: undefined }, { id: undefined, boatNo: '1234', name: 'S.K', hasTrack: false, isMe: true });
  assert.match(e.id, /^re_[0-9a-f]{24}$/);
  const again = await json(await api('POST', `/api/races/${race.id}/entries`, p, { boatNo: '5678', displayName: '' }), 201);
  assert.equal(again.id, e.id); assert.equal(again.boatNo, '5678'); assert.equal(again.name, null);
  assert.equal(Number(h.db.prepare('SELECT COUNT(*) AS n FROM race_entries WHERE race_id = ?').get(race.id).n), 1);
  assert.equal(h.db.prepare('SELECT display_name FROM race_entries WHERE id = ?').get(e.id).display_name, '');
  const unset = await json(await api('POST', `/api/races/${race.id}/entries`, p, { boatNo: '5678' }), 201);
  assert.equal(unset.name, ACCOUNT_SECRET); // displayName を送らない = アカウント名
  assert.equal(h.db.prepare('SELECT display_name FROM race_entries WHERE id = ?').get(e.id).display_name, null);
  // 詳細: 自分の参加だけ isMe。myEntryId・entryCount・joined
  const eq = await join(q, race.id, { boatNo: '9', displayName: 'Team Aoyama' });
  const asP = await detail(p, race.id);
  assert.equal(asP.myEntryId, e.id); assert.equal(asP.joined, true); assert.equal(asP.entryCount, 2);
  assert.deepEqual(asP.entries.map((x) => [x.id, x.boatNo, x.name, x.hasTrack, x.isMe]), [[e.id, '5678', ACCOUNT_SECRET, false, true], [eq.id, '9', 'Team Aoyama', false, false]]);
  const asQ = await detail(q, race.id);
  assert.deepEqual(asQ.entries.map((x) => x.isMe), [false, true]);
  assert.equal((await detail(a, race.id)).myEntryId, null);
  // 入力の不正
  for (const b of [{}, { boatNo: '' }, { boatNo: 5 }, { boatNo: 'a'.repeat(21) }, { boatNo: '1', displayName: 5 }, { boatNo: '1', displayName: 'a'.repeat(41) }]) {
    assert.equal((await api('POST', `/api/races/${race.id}/entries`, q, b)).status, 422, JSON.stringify(b));
  }
  assert.equal((await api('POST', `/api/races/${race.id}/entries`, null, { boatNo: '1' })).status, 401);
});

test('応答に、乗員・ほかの人の userId・メール・表示名にしなかった氏名を出さない。参加しても記録の公開範囲は変わらない', { skip }, async () => {
  reset();
  const a = mkU(); const p = mkU(ACCOUNT_SECRET); const q = mkU();
  const org = h.mkOrg(a);
  const race = await mkRace(a, {}, orgH(org));
  const ep = await join(p, race.id, { boatNo: '1', displayName: 'S.K' }); // 氏名は出さない設定
  await join(q, race.id, { boatNo: '2', displayName: '' });
  const pts = racePath();
  const sid = await recordSession(p, pts, { visibility: 'private' });
  assert.equal(sessionVisibility(sid), 'private');
  assert.equal((await attach(p, race.id, sid)).status, 200);
  await json(await api('POST', `/api/races/${race.id}/penalties`, a, { entryId: ep.id, kind: 'other', t: RS + MIN }), 201);
  await json(await api('PUT', `/api/races/${race.id}/entries/${ep.id}/finish`, a, { finishedMs: RS + 20 * MIN }), 200);
  assert.equal(sessionVisibility(sid), 'private'); // 参加・記録の紐付け・結果の計算のあとも

  const secrets = [ACCOUNT_SECRET, CREW_SECRET, p.user.id, q.user.id, a.user.id, '@example.test', 'userId', 'crew', 'email'];
  const bodies = {
    list: await json(await api('GET', '/api/races', q), 200),
    detail: await detail(q, race.id),
    detailAdmin: await detail(a, race.id),
    results: await results(q, race.id),
    tracks: await json(await api('GET', `/api/races/${race.id}/tracks`, q), 200),
    videos: await json(await api('GET', `/api/races/${race.id}/videos`, q), 200),
    entry: await json(await api('PATCH', `/api/races/${race.id}/entries/me`, p, { boatNo: '1' }), 200),
  };
  for (const [k, b] of Object.entries(bodies)) assert.deepEqual(leaked(b, secrets), [], `${k} に出ている`);
  // 記録そのものの API は今までどおり持ち主だけ(レースに付けても、ほかの人は読めない)
  assert.equal((await api('GET', `/api/sessions/${sid}/track`, q)).status, 404);
  assert.equal((await api('GET', `/api/sessions/${sid}`, a)).status, 404);
  assert.equal((await api('GET', `/api/sessions/${sid}/track`, p)).status, 200);
  assert.ok(bodies.tracks.tracks[0].points.length > 100); // レースの航跡としては見える
});

test('PATCH・DELETE /api/races/:id/entries/me: 自分の参加だけ。参加していなければ 404。記録は本人のものだけ付けられる', { skip }, async () => {
  reset();
  const a = mkU(); const p = mkU(); const q = mkU();
  const race = await mkRace(a);
  assert.equal((await api('PATCH', `/api/races/${race.id}/entries/me`, p, { boatNo: '2' })).status, 404);
  assert.equal((await api('DELETE', `/api/races/${race.id}/entries/me`, p)).status, 404);
  const e = await join(p, race.id);
  const patch = (u, b) => api('PATCH', `/api/races/${race.id}/entries/me`, u, b);
  const r = await json(await patch(p, { boatNo: '77', displayName: 'M.R' }), 200);
  assert.deepEqual({ ...r, id: undefined }, { id: undefined, boatNo: '77', name: 'M.R', hasTrack: false, isMe: true });
  assert.equal((await json(await patch(p, { displayName: null }), 200)).name, p.user.name); // null でアカウント名に戻る
  assert.equal((await json(await patch(p, { displayName: '' }), 200)).name, null);
  for (const b of [{}, { boatNo: '' }, { sessionId: 5 }, { displayName: 5 }]) assert.equal((await patch(p, b)).status, 422, JSON.stringify(b));
  // 記録: 本人の記録だけ。他人の記録・無い記録は同じ 404。何も変わらない
  const mine = await recordSession(p, racePath());
  const others = await recordSession(q, racePath());
  const miss = await patch(p, { sessionId: others });
  const none = await patch(p, { sessionId: randomUUID() });
  assert.equal(miss.status, 404); assert.equal(none.status, 404);
  assert.deepEqual(await miss.json(), await none.json());
  assert.equal(h.db.prepare('SELECT session_id FROM race_entries WHERE id = ?').get(e.id).session_id, null);
  assert.equal((await json(await patch(p, { sessionId: mine }), 200)).hasTrack, true);
  assert.equal(h.db.prepare('SELECT session_id FROM race_entries WHERE id = ?').get(e.id).session_id, mine);
  // 消すと、位置の点・ペナルティも消える
  h.races.insertLive(e.id, [{ t: RS, lat: 35, lon: 139, speed: null }]);
  await json(await api('POST', `/api/races/${race.id}/penalties`, a, { entryId: e.id, kind: 'other' }), 201);
  assert.equal((await api('DELETE', `/api/races/${race.id}/entries/me`, p)).status, 204);
  assert.equal(Number(h.db.prepare('SELECT COUNT(*) AS n FROM race_entries WHERE id = ?').get(e.id).n), 0);
  assert.equal(Number(h.db.prepare('SELECT COUNT(*) AS n FROM race_live_points WHERE entry_id = ?').get(e.id).n), 0);
  assert.equal(Number(h.db.prepare('SELECT COUNT(*) AS n FROM race_penalties WHERE entry_id = ?').get(e.id).n), 0);
  assert.equal(Number(h.db.prepare('SELECT COUNT(*) AS n FROM rec_sessions WHERE id = ?').get(mine).n), 1); // 記録は残る
});

// ---- レース中の位置と航跡 ----

const lp = (t, extra = {}) => ({ t, lat: 35.3 + (t - RS) * 1e-8, lon: 139.48, speed: 2.5, ...extra });

test('POST /live: 参加者だけ・live のときだけ・200 点まで。重複した時刻は無視。レースの時間の外の点は捨てる', { skip }, async () => {
  reset();
  const a = mkU(); const p = mkU(); const out = mkU();
  const race = await mkRace(a);
  const post = (u, points, id = race.id) => api('POST', `/api/races/${id}/live`, u, { points });
  // 参加していない人は 403(読めるが参加者ではない)
  const nr = await post(out, [lp(RS)]);
  assert.equal(nr.status, 403); assert.equal((await nr.json()).error.code, 'not_entered');
  const e = await join(p, race.id);
  assert.equal((await post(null, [lp(RS)])).status, 401);
  assert.equal((await post(p, [lp(RS), lp(RS + 1000), lp(RS + 1000)])).status, 204); // 重複した時刻
  assert.equal((await post(p, [lp(RS + 1000, { lat: 36 }), lp(RS + 2000)])).status, 204);
  const rows = h.db.prepare('SELECT t, lat FROM race_live_points WHERE entry_id = ? ORDER BY t').all(e.id);
  assert.deepEqual(rows.map((r) => r.t), [RS, RS + 1000, RS + 2000]);
  assert.ok(rows[1].lat < 35.4); // 先に入った点が残る
  // レースの時間の外(開始の 30 分より前・終了より後)は入れない
  assert.equal((await post(p, [lp(RS - 31 * MIN), lp(RS + 12 * HOUR + 1), lp(RS + 3000)])).status, 204);
  assert.deepEqual(h.db.prepare('SELECT t FROM race_live_points WHERE entry_id = ? ORDER BY t').all(e.id).map((r) => r.t), [RS, RS + 1000, RS + 2000, RS + 3000]);
  // 1 回 200 点まで、1 点でも不正なら全部不可
  assert.equal((await post(p, Array.from({ length: 201 }, (_, i) => lp(RS + 10_000 + i)))).status, 422);
  assert.equal((await post(p, Array.from({ length: 200 }, (_, i) => lp(RS + 10_000 + i)))).status, 204);
  assert.equal((await post(p, [lp(RS + 500_000), { t: 1, lat: 99, lon: 0 }])).status, 422);
  assert.equal(Number(h.db.prepare('SELECT COUNT(*) AS n FROM race_live_points WHERE entry_id = ?').get(e.id).n), 204);
  for (const body of [{}, { points: [] }, { points: 'x' }, { points: [lp(RS, { speed: -1 })] }, null]) {
    assert.equal((await api('POST', `/api/races/${race.id}/live`, p, body)).status, 422, JSON.stringify(body));
  }
  // live のときだけ: 開始前・終了後は 409
  const up = await mkRace(a, { startsAt: state.now + HOUR });
  await join(p, up.id);
  const r409 = await post(p, [lp(state.now + HOUR)], up.id);
  assert.equal(r409.status, 409); assert.equal((await r409.json()).error.code, 'race_not_live');
  const ended = await mkRace(a);
  await join(p, ended.id);
  await api('POST', `/api/races/${ended.id}/end`, a);
  assert.equal((await post(p, [lp(RS + 4000)], ended.id)).status, 409);
});

test('GET /tracks: 位置の点を since より後だけ・レースの時間の中だけ返す。now を添える。点が無い艇は出さない', { skip }, async () => {
  reset();
  const a = mkU(); const p = mkU(); const q = mkU();
  const race = await mkRace(a);
  const ep = await join(p, race.id); await join(q, race.id);
  await api('POST', `/api/races/${race.id}/live`, p, { points: [lp(RS), lp(RS + 1000), lp(RS + 2000)] });
  // レースの時間の外の点が(別の経路で)入っていても出さない
  h.races.insertLive(ep.id, [lp(RS - 40 * MIN), lp(RS + 13 * HOUR)]);
  const get = async (qs = '') => json(await api('GET', `/api/races/${race.id}/tracks${qs}`, q), 200);
  const all = await get();
  assert.equal(all.now, state.now);
  assert.deepEqual(all.tracks.map((t) => t.entryId), [ep.id]);
  assert.deepEqual(all.tracks[0].points.map((x) => x[0]), [RS, RS + 1000, RS + 2000]);
  assert.deepEqual(all.tracks[0].points[0], [RS, 35.3, 139.48, 2.5]);
  assert.deepEqual((await get(`?since=${RS + 1000}`)).tracks[0].points.map((x) => x[0]), [RS + 2000]);
  assert.deepEqual((await get(`?since=${RS + 2000}`)).tracks, []);
  for (const bad of ['?since=abc', '?since=-1', '?since=1.5', '?since=']) assert.equal((await api('GET', `/api/races/${race.id}/tracks${bad}`, q)).status, 422, bad);
  // 終了したレースは、終了の時刻までの点だけ
  state.now = RS + 3 * MIN;
  await api('POST', `/api/races/${race.id}/end`, a);
  h.races.insertLive(ep.id, [lp(RS + 5 * MIN)]);
  assert.deepEqual((await get()).tracks[0].points.map((x) => x[0]), [RS, RS + 1000, RS + 2000]);
  reset();
});

test('GET /tracks: 1 艇 1500 点までに間引く(最初と最後は残る)。確定した記録の航跡はレースの時間の中だけ', { skip }, async () => {
  reset();
  const a = mkU(); const p = mkU(); const q = mkU();
  const race = await mkRace(a);
  const ep = await join(p, race.id); const eq = await join(q, race.id);
  h.races.insertLive(ep.id, Array.from({ length: 2000 }, (_, i) => lp(RS + i * 1000)));
  const thin = (await json(await api('GET', `/api/races/${race.id}/tracks`, a), 200)).tracks.find((t) => t.entryId === ep.id).points;
  assert.equal(thin.length, 1500);
  assert.equal(thin[0][0], RS); assert.equal(thin[1499][0], RS + 1999_000);
  assert.ok(thin.every((x, i) => i === 0 || x[0] > thin[i - 1][0]));
  // 確定した記録: 開始の 30 分前より前の点は出さず、3000 点は 1500 点に間引く
  const pts = round7(path([{ secs: 3000 }], { t0: RS - 40 * MIN })); // 開始の 40 分前から 3000 秒
  const sid = await recordSession(q, pts);
  assert.equal((await attach(q, race.id, sid)).status, 200);
  const tr = (await json(await api('GET', `/api/races/${race.id}/tracks`, a), 200)).tracks.find((t) => t.entryId === eq.id).points;
  assert.equal(tr.length, 1500);
  assert.ok(tr[0][0] >= RS - 30 * MIN && tr[0][0] < RS - 30 * MIN + 2000, `最初の点は窓の始め: ${tr[0][0]}`);
  assert.equal(tr[1499][0], pts[3000].t);
  assert.ok(tr.every((x) => x[0] >= RS - 30 * MIN));
  assert.equal(tr[0].length, 4);
  // since は確定した記録にも効く
  const since = pts[2990].t;
  assert.deepEqual((await json(await api('GET', `/api/races/${race.id}/tracks?since=${since}`, a), 200)).tracks.find((t) => t.entryId === eq.id).points.map((x) => x[0]),
    pts.slice(2991).map((x) => x.t));
});

// ---- 記録から出る結果 ----

test('記録の finalize のあと: 位置の点を消し、フィニッシュと旋回を計算する。スタート前・フィニッシュ後の旋回は罰にしない', { skip }, async () => {
  reset();
  const a = mkU(); const p = mkU();
  const pts = racePath();
  const race = await mkRace(a, { finishLine: finishLineOf(pts) });
  const e = await join(p, race.id);
  // 記録の登録 → 参加に付ける(まだ確定していない)→ レース中の点を送る → 確定
  const sid = await startSession(p, pts[0].t);
  assert.equal((await attach(p, race.id, sid)).status, 200);
  assert.deepEqual((await results(p, race.id)).penalties, []);
  await api('POST', `/api/races/${race.id}/live`, p, { points: [lp(RS), lp(RS + 1000)] });
  assert.equal((await detail(p, race.id)).entries[0].hasTrack, true); // 位置の点がある
  await finalizeSession(p, sid, pts);
  assert.equal(Number(h.db.prepare('SELECT COUNT(*) AS n FROM race_live_points WHERE entry_id = ?').get(e.id).n), 0);
  const r = await results(p, race.id);
  assert.deepEqual(r.results, [{ entryId: e.id, rank: 1, boatNo: '1234', name: p.user.name, finishedMs: FINISH_MS, elapsedMs: 115_500, gapMs: 0, penaltyCount: 1 }]);
  assert.equal(r.penalties.length, 1);
  const pen = r.penalties[0];
  assert.deepEqual(Object.keys(pen).sort(), ['entryId', 'id', 'kind', 'lat', 'lon', 'source', 't']);
  assert.equal(pen.kind, 'turn360'); assert.equal(pen.source, 'auto'); assert.equal(pen.entryId, e.id);
  assert.ok(pen.t > RS + 30_000 && pen.t < RS + 56_000, `レース中の旋回: ${pen.t - RS}`);
  assert.equal(typeof pen.lat, 'number'); assert.equal(typeof pen.lon, 'number');
  assert.equal(h.db.prepare('SELECT finish_source FROM race_entries WHERE id = ?').get(e.id).finish_source, 'auto');
  // 確定の再送(同じ内容)で、結果は二重にならない
  assert.equal((await api('POST', `/api/sessions/${sid}/finalize`, p, { endedMs: pts[pts.length - 1].t, chunkCount: 1 })).status, 200);
  assert.equal((await results(p, race.id)).penalties.length, 1);
  assert.equal(Number(h.db.prepare("SELECT COUNT(*) AS n FROM race_penalties WHERE entry_id = ? AND source = 'auto'").get(e.id).n), 1);
  assert.equal(sessionVisibility(sid), 'private');
  // 確定した記録の航跡が使われる(位置の点ではなく)
  const tr = (await json(await api('GET', `/api/races/${race.id}/tracks`, a), 200)).tracks[0];
  assert.equal(tr.points[0][0], pts[0].t); assert.equal(tr.points.length, pts.length);
});

test('確定済みの記録を後から付けても、同じ計算をする。別の記録に替える・外すと、前の記録から出した結果は消える', { skip }, async () => {
  reset();
  const a = mkU(); const p = mkU();
  const pts = racePath();
  const race = await mkRace(a, { finishLine: finishLineOf(pts) });
  const e = await join(p, race.id);
  const sid = await recordSession(p, pts);
  assert.equal((await results(p, race.id)).results[0].finishedMs, null); // まだ付けていない
  await json(await attach(p, race.id, sid), 200);
  const r = await results(p, race.id);
  assert.equal(r.results[0].finishedMs, FINISH_MS); assert.equal(r.penalties.length, 1);
  // フィニッシュしない別の記録(レースの前だけ)に替える
  const other = await recordSession(p, round7(path([{ secs: 100 }], { t0: RS - 10 * MIN })));
  await json(await attach(p, race.id, other), 200);
  const r2 = await results(p, race.id);
  assert.equal(r2.results[0].finishedMs, null); assert.deepEqual(r2.penalties, []);
  // 手入力のフィニッシュは、外しても残る
  await json(await api('PUT', `/api/races/${race.id}/entries/${e.id}/finish`, a, { finishedMs: RS + 99_000 }), 200);
  await json(await attach(p, race.id, sid), 200); // 元の記録に戻す(手入力は上書きしない)
  assert.equal((await results(p, race.id)).results[0].finishedMs, RS + 99_000);
  assert.equal((await results(p, race.id)).penalties.length, 1);
  await json(await attach(p, race.id, null), 200);
  const r3 = await results(p, race.id);
  assert.equal(r3.results[0].finishedMs, RS + 99_000); assert.deepEqual(r3.penalties, []);
  assert.equal((await detail(p, race.id)).entries[0].hasTrack, false);
});

test('手入力のフィニッシュは再計算で上書きしない(null も)。自動のペナルティは作り直し、取り消し済みは復活しない', { skip }, async () => {
  reset();
  const a = mkU(); const p = mkU();
  const pts = racePath();
  const race = await mkRace(a);
  const e = await join(p, race.id);
  const sid = await recordSession(p, pts);
  await json(await attach(p, race.id, sid), 200);
  // 線が無い: フィニッシュなし。旋回は開始以後の 2 回(レース中 + 線のあとに見える 1 周)
  const r0 = await results(p, race.id);
  assert.equal(r0.results[0].finishedMs, null);
  assert.equal(r0.penalties.length, 2);
  // 線を引く → 計算し直し: フィニッシュが付き、フィニッシュ後の旋回は罰でなくなる
  await json(await api('PATCH', `/api/races/${race.id}`, a, { finishLine: finishLineOf(pts) }), 200);
  const r1 = await results(p, race.id);
  assert.equal(r1.results[0].finishedMs, FINISH_MS); assert.equal(r1.penalties.length, 1);
  // 旋回を取り消す → 再計算(同じ記録の再送・レースの設定の変更・確定の再送)でも復活しない。行は残る
  assert.equal((await api('DELETE', `/api/races/${race.id}/penalties/${r1.penalties[0].id}`, a)).status, 204);
  assert.equal((await results(p, race.id)).results[0].penaltyCount, 0);
  await json(await attach(p, race.id, sid), 200);
  await json(await api('PATCH', `/api/races/${race.id}`, a, { startsAt: RS - 1000 }), 200);
  await api('POST', `/api/sessions/${sid}/finalize`, p, { endedMs: pts[pts.length - 1].t, chunkCount: 1 });
  assert.deepEqual((await results(p, race.id)).penalties, []);
  assert.equal(Number(h.db.prepare("SELECT COUNT(*) AS n FROM race_penalties WHERE entry_id = ? AND cancelled_at IS NOT NULL").get(e.id).n), 1);
  // 手入力のフィニッシュ: 再計算(線の変更)で上書きしない
  await json(await api('PUT', `/api/races/${race.id}/entries/${e.id}/finish`, a, { finishedMs: RS + 130_000 }), 200);
  await json(await api('PATCH', `/api/races/${race.id}`, a, { finishLine: finishLineOf(pts) }), 200);
  assert.equal((await results(p, race.id)).results[0].finishedMs, RS + 130_000);
  assert.equal(h.db.prepare('SELECT finish_source FROM race_entries WHERE id = ?').get(e.id).finish_source, 'manual');
  // 手入力の「フィニッシュなし」(null)も、再計算で戻らない
  await json(await api('PUT', `/api/races/${race.id}/entries/${e.id}/finish`, a, { finishedMs: null }), 200);
  await json(await attach(p, race.id, sid), 200);
  await json(await api('PATCH', `/api/races/${race.id}`, a, { finishLine: null }), 200);
  await json(await api('PATCH', `/api/races/${race.id}`, a, { finishLine: finishLineOf(pts) }), 200);
  assert.equal((await results(p, race.id)).results[0].finishedMs, null);
  // 手入力のペナルティは再計算で消えない
  const man = await json(await api('POST', `/api/races/${race.id}/penalties`, a, { entryId: e.id, kind: 'turn720', t: RS + 20_000 }), 201);
  await json(await attach(p, race.id, sid), 200);
  assert.deepEqual((await results(p, race.id)).penalties.map((x) => x.id), [man.id]);
});

test('記録を消すと(DELETE /api/sessions/:id)、参加から外れ、その記録から出した結果も消える。手入力は残る', { skip }, async () => {
  reset();
  const a = mkU(); const p = mkU();
  const pts = racePath();
  const race = await mkRace(a, { finishLine: finishLineOf(pts) });
  const e = await join(p, race.id);
  const sid = await recordSession(p, pts);
  await json(await attach(p, race.id, sid), 200);
  const man = await json(await api('POST', `/api/races/${race.id}/penalties`, a, { entryId: e.id, kind: 'other' }), 201);
  assert.equal((await results(p, race.id)).results[0].finishedMs, FINISH_MS);
  assert.equal((await api('DELETE', `/api/sessions/${sid}`, p)).status, 204);
  const row = h.db.prepare('SELECT session_id, finished_ms, finish_source FROM race_entries WHERE id = ?').get(e.id);
  assert.deepEqual({ ...row }, { session_id: null, finished_ms: null, finish_source: null });
  assert.deepEqual((await results(p, race.id)).penalties.map((x) => x.id), [man.id]);
  assert.equal((await detail(p, race.id)).entries[0].hasTrack, false);
  assert.deepEqual((await json(await api('GET', `/api/races/${race.id}/tracks`, p), 200)).tracks, []);
});

test('同じ記録を付け直す再送では計算し直さない。記録の確定の再送・線の変更・外して付け直すときは、今までどおり計算する', { skip }, async () => {
  reset();
  const a = mkU(); const p = mkU();
  const pts = racePath();
  const race = await mkRace(a, { finishLine: finishLineOf(pts) });
  const e = await join(p, race.id);
  const sid = await recordSession(p, pts);
  await json(await attach(p, race.id, sid), 200);
  // 保存した結果に印を付ける。計算し直すと FINISH_MS に戻る
  const mark = () => h.db.prepare('UPDATE race_entries SET finished_ms = ? WHERE id = ?').run(RS + 1, e.id);
  const finished = async () => (await results(p, race.id)).results[0].finishedMs;
  mark();
  await json(await attach(p, race.id, sid), 200);
  const patched = await json(await api('PATCH', `/api/races/${race.id}/entries/me`, p, { boatNo: '88', sessionId: sid }), 200);
  assert.equal(patched.boatNo, '88'); // ほかの項目は変わる
  assert.equal(await finished(), RS + 1);
  assert.equal((await api('POST', `/api/sessions/${sid}/finalize`, p, { endedMs: pts[pts.length - 1].t, chunkCount: 1 })).status, 200);
  assert.equal(await finished(), FINISH_MS);
  mark();
  await json(await api('PATCH', `/api/races/${race.id}`, a, { finishLine: finishLineOf(pts) }), 200);
  assert.equal(await finished(), FINISH_MS);
  await json(await attach(p, race.id, null), 200);
  await json(await attach(p, race.id, sid), 200);
  assert.equal(await finished(), FINISH_MS);
});

test('記録を付けたときの計算に失敗したら(500)、同じ記録の再送で計算し直す', { skip }, async () => {
  reset();
  const a = mkU(); const p = mkU();
  const pts = racePath();
  const race = await mkRace(a, { finishLine: finishLineOf(pts) });
  await join(p, race.id);
  const sid = await recordSession(p, pts);
  const saved = h.db.prepare('SELECT points FROM tracks WHERE session_id = ?').get(sid).points;
  const setPoints = (v) => h.db.prepare('UPDATE tracks SET points = ? WHERE session_id = ?').run(v, sid);
  setPoints('{broken'); // 計算を失敗させる
  const orig = console.error;
  console.error = () => {};
  try { assert.equal((await attach(p, race.id, sid)).status, 500); } finally { console.error = orig; }
  setPoints(saved);
  await json(await attach(p, race.id, sid), 200);
  assert.equal((await results(p, race.id)).results[0].finishedMs, FINISH_MS);
});

// ---- 結果・ペナルティの手入力 ----

test('結果: フィニッシュの早い順。同時刻は同順位。無い艇は最後で順位 null。ペナルティの件数は時間に足さない', { skip }, async () => {
  reset();
  const a = mkU(); const u1 = mkU(); const u2 = mkU(); const u3 = mkU(); const u4 = mkU();
  const race = await mkRace(a);
  const e1 = await join(u1, race.id, { boatNo: '1', displayName: 'A' });
  const e2 = await join(u2, race.id, { boatNo: '2', displayName: 'B' });
  const e3 = await join(u3, race.id, { boatNo: '3', displayName: 'C' });
  const e4 = await join(u4, race.id, { boatNo: '4', displayName: 'D' });
  const put = (e, finishedMs, u = a) => api('PUT', `/api/races/${race.id}/entries/${e.id}/finish`, u, { finishedMs });
  assert.equal((await put(e1, RS + 41 * MIN + 36_000)).status, 200);
  assert.equal((await put(e2, RS + 41 * MIN + 8000)).status, 200);
  const last = await json(await put(e3, RS + 41 * MIN + 8000), 200);
  assert.deepEqual(last, await results(a, race.id)); // PUT の応答は GET results と同じ形
  await json(await api('POST', `/api/races/${race.id}/penalties`, a, { entryId: e1.id, kind: 'turn360', t: RS + 10 * MIN }), 201);
  await json(await api('POST', `/api/races/${race.id}/penalties`, a, { entryId: e1.id, kind: 'other' }), 201);
  const r = await results(u4, race.id);
  assert.deepEqual(r.results.map((x) => [x.name, x.rank, x.elapsedMs, x.gapMs, x.penaltyCount]), [
    ['B', 1, 41 * MIN + 8000, 0, 0], ['C', 1, 41 * MIN + 8000, 0, 0], ['A', 3, 41 * MIN + 36_000, 28_000, 2], ['D', null, null, null, 0],
  ]);
  assert.deepEqual(r.results[0], { entryId: e2.id, rank: 1, boatNo: '2', name: 'B', finishedMs: RS + 41 * MIN + 8000, elapsedMs: 41 * MIN + 8000, gapMs: 0, penaltyCount: 0 });
  assert.deepEqual(r.results[3], { entryId: e4.id, rank: null, boatNo: '4', name: 'D', finishedMs: null, elapsedMs: null, gapMs: null, penaltyCount: 0 });
  // 検証: 開始より前・12 時間より後・小数は 422。ほかのレースの参加は 404。参加者は 403
  for (const ms of [RS - 1, RS + 12 * HOUR + 1, 1.5, 'x', undefined]) assert.equal((await put(e4, ms)).status, 422, String(ms));
  assert.equal((await api('PUT', `/api/races/${race.id}/entries/${e4.id}/finish`, a, {})).status, 422);
  assert.equal((await api('PUT', `/api/races/${race.id}/entries/re_nothing/finish`, a, { finishedMs: null })).status, 404);
  const other = await mkRace(a); const eo = await join(a, other.id);
  assert.equal((await api('PUT', `/api/races/${race.id}/entries/${eo.id}/finish`, a, { finishedMs: null })).status, 404);
  assert.equal((await put(e4, RS + HOUR, u4)).status, 403);
  // null で「フィニッシュなし」に戻せる
  await put(e2, null);
  assert.deepEqual((await results(a, race.id)).results.map((x) => [x.name, x.rank]), [['C', 1], ['A', 2], ['B', null], ['D', null]]);
});

test('ペナルティ: 追加は 201(手入力)、取り消すと件数から外れ、もう一度は 404。種類・参加・時刻の不正は 422', { skip }, async () => {
  reset();
  const a = mkU(); const p = mkU();
  const race = await mkRace(a);
  const e = await join(p, race.id);
  const add = (body, u = a) => api('POST', `/api/races/${race.id}/penalties`, u, body);
  const pen = await json(await add({ entryId: e.id, kind: 'turn720', t: RS + MIN }), 201);
  assert.deepEqual({ ...pen, id: undefined }, { id: undefined, entryId: e.id, kind: 'turn720', source: 'manual', t: RS + MIN, lat: null, lon: null });
  const noTime = await json(await add({ entryId: e.id, kind: 'other' }), 201);
  assert.equal(noTime.t, null);
  assert.equal((await results(p, race.id)).results[0].penaltyCount, 2);
  assert.deepEqual((await results(p, race.id)).penalties.map((x) => x.id).sort(), [pen.id, noTime.id].sort());
  assert.equal((await api('DELETE', `/api/races/${race.id}/penalties/${pen.id}`, a)).status, 204);
  assert.equal((await api('DELETE', `/api/races/${race.id}/penalties/${pen.id}`, a)).status, 404); // 取り消し済み
  assert.equal((await api('DELETE', `/api/races/${race.id}/penalties/rp_nothing`, a)).status, 404);
  assert.deepEqual((await results(p, race.id)).penalties.map((x) => x.id), [noTime.id]);
  assert.equal((await results(p, race.id)).results[0].penaltyCount, 1);
  assert.equal(h.db.prepare('SELECT source FROM race_penalties WHERE id = ?').get(pen.id).source, 'manual');
  assert.ok(h.db.prepare('SELECT cancelled_at FROM race_penalties WHERE id = ?').get(pen.id).cancelled_at != null);
  for (const b of [{}, { entryId: e.id }, { entryId: e.id, kind: 'turn540' }, { kind: 'other' }, { entryId: e.id, kind: 'other', t: 5 },
    { entryId: e.id, kind: 'other', t: 'x' }, { entryId: 're_nothing', kind: 'other' }]) {
    assert.equal((await add(b)).status, 422, JSON.stringify(b));
  }
  // ほかのレースの参加には付けられない。別のレースのペナルティは取り消せない
  const other = await mkRace(a); const eo = await join(p, other.id);
  assert.equal((await add({ entryId: eo.id, kind: 'other' })).status, 422);
  const po = await json(await api('POST', `/api/races/${other.id}/penalties`, a, { entryId: eo.id, kind: 'other' }), 201);
  assert.equal((await api('DELETE', `/api/races/${race.id}/penalties/${po.id}`, a)).status, 404);
  assert.equal((await add({ entryId: e.id, kind: 'other' }, p)).status, 403); // 参加者でも管理者ではない
});

// ---- 動画 ----

let vseq = 0;
const mkVideo = (org, uploader, over = {}) => {
  vseq += 1;
  return h.videos.create({
    id: `rv_${randomUUID()}`, orgId: org.id, practiceDate: '2026-10-26', uploaderUserId: uploader.user.id, originalName: `r${vseq}.mov`,
    recordedAt: RS + vseq, durationS: 60, sizeBytes: 300, storage: 'r2', r2Key: `videos/${org.id}/r${vseq}.mp4`, status: 'ready', createdAt: 0, ...over,
  });
};

test('動画: 本人が上げた動画だけ共有できる。一覧・共有をやめる(共有した人か管理者)', { skip }, async () => {
  reset();
  const a = mkU(); const p = mkU(); const q = mkU();
  const org = h.mkOrg(p);
  const race = await mkRace(a);
  const ep = await join(p, race.id);
  const mine = mkVideo(org, p, { durationS: 75 });
  const notMine = mkVideo(org, a);
  const uploading = mkVideo(org, p, { status: 'uploading' });
  const share = (u, videoId) => api('POST', `/api/races/${race.id}/videos`, u, { videoId });
  const shared = await json(await share(p, mine.id), 201);
  assert.deepEqual(shared, { id: mine.id, durationS: 75, recordedAt: mine.recordedAt, offsetMs: 0, sharedAt: state.now, entryId: ep.id, isMine: true, canDelete: true });
  assert.equal((await share(p, mine.id)).status, 201); // 再送は何も増やさない
  assert.equal((await share(p, notMine.id)).status, 404); // 他人の動画
  assert.equal((await share(p, 'rv_nothing')).status, 404); // 無い動画(他人の動画と同じ 404)
  const nr = await share(p, uploading.id);
  assert.equal(nr.status, 409); assert.equal((await nr.json()).error.code, 'not_ready');
  assert.equal((await share(p, undefined)).status, 422);
  assert.equal(Number(h.db.prepare('SELECT COUNT(*) AS n FROM race_videos WHERE race_id = ?').get(race.id).n), 1);
  // 一覧: 組織の外の人にも見える。自分のものかと消せるかは人ごと。動画の組織・ファイル名・アップロードした人は出さない
  const asQ = await json(await api('GET', `/api/races/${race.id}/videos`, q), 200);
  assert.deepEqual(asQ.videos, [{ ...shared, isMine: false, canDelete: false }]);
  assert.equal((await json(await api('GET', `/api/races/${race.id}/videos`, a), 200)).videos[0].canDelete, true); // 管理者
  assert.deepEqual(leaked(asQ, [org.id, '.mov', p.user.id, 'orgId', 'originalName']), []);
  // 共有をやめる: 共有した人か管理者。ほかの人は 403、無い共有は 404
  assert.equal((await api('DELETE', `/api/races/${race.id}/videos/${mine.id}`, q)).status, 403);
  assert.equal((await api('DELETE', `/api/races/${race.id}/videos/rv_nothing`, p)).status, 404);
  assert.equal((await api('DELETE', `/api/races/${race.id}/videos/${mine.id}`, p)).status, 204);
  assert.deepEqual((await json(await api('GET', `/api/races/${race.id}/videos`, q), 200)).videos, []);
  await share(p, mine.id);
  assert.equal((await api('DELETE', `/api/races/${race.id}/videos/${mine.id}`, a)).status, 204);
  assert.equal(Number(h.db.prepare('SELECT COUNT(*) AS n FROM videos WHERE id = ?').get(mine.id).n), 1); // 動画そのものは残る
});

test('動画の再生: 共有された動画だけ、組織の外の人にも練習動画と同じ処理で再生できる。共有していない動画・読めないレースは 404', { skip }, async () => {
  reset();
  const a = mkU(); const p = mkU(); const viewer = mkU(); const hiddenFrom = mkU();
  const org = h.mkOrg(p);
  const orgA = h.mkOrg(a);
  const pubRace = await mkRace(a);
  const orgRace = await mkRace(a, { visibility: 'org' }, orgH(orgA));
  await join(p, pubRace.id);
  const ready = mkVideo(org, p);
  const archived = mkVideo(org, p, { status: 'archived', driveFileId: 'FILE1', storage: 'drive' });
  const unshared = mkVideo(org, p);
  const failed = mkVideo(org, p);
  for (const v of [ready, archived, failed]) await json(await api('POST', `/api/races/${pubRace.id}/videos`, p, { videoId: v.id }), 201);
  h.videos.setStatus(failed.id, 'ready', 'failed');
  // 練習動画の API は組織の外の人には 404 のまま
  assert.equal((await api('GET', `/api/videos/${ready.id}/stream`, viewer)).status, 404);
  const s = await json(await api('GET', `/api/races/${pubRace.id}/videos/${ready.id}/stream`, viewer), 200);
  assert.match(s.url, /^https:\/\/acc\.r2\.cloudflarestorage\.com\/bkt\/videos\/.*X-Amz-Signature=/);
  assert.equal(s.expiresAt, state.now + 7200 * 1000);
  const sa = await json(await api('GET', `/api/races/${pubRace.id}/videos/${archived.id}/stream`, viewer), 200);
  assert.deepEqual(sa, { url: `/api/races/${pubRace.id}/videos/${archived.id}/media`, expiresAt: null });
  const media = await api('GET', sa.url, viewer);
  assert.equal(media.status, 200);
  assert.equal(Buffer.from(await media.arrayBuffer()).length, 300);
  assert.equal((await api('GET', sa.url, null)).status, 401);
  // 共有していない動画・消えた共有・別のレースの動画は 404。再生できない状態(failed)は 409
  assert.equal((await api('GET', `/api/races/${pubRace.id}/videos/${unshared.id}/stream`, p)).status, 404);
  assert.equal((await api('GET', `/api/races/${orgRace.id}/videos/${ready.id}/stream`, a)).status, 404);
  assert.equal((await api('GET', `/api/races/${pubRace.id}/videos/${failed.id}/stream`, viewer)).status, 409);
  assert.equal((await api('GET', `/api/races/${pubRace.id}/videos/${ready.id}/media`, viewer)).status, 409); // archived 以外の /media
  // 読めないレースの動画は、共有されていても 404
  await json(await api('POST', `/api/races/${orgRace.id}/videos`, a, { videoId: mkVideo(orgA, a).id }), 201);
  const inOrg = h.db.prepare('SELECT video_id FROM race_videos WHERE race_id = ?').get(orgRace.id).video_id;
  assert.equal((await api('GET', `/api/races/${orgRace.id}/videos/${inOrg}/stream`, hiddenFrom)).status, 404);
  assert.equal((await api('GET', `/api/races/${orgRace.id}/videos`, hiddenFrom)).status, 404);
  // 動画の一覧には、再生できない動画(failed)は出ない
  assert.deepEqual((await json(await api('GET', `/api/races/${pubRace.id}/videos`, viewer), 200)).videos.map((v) => v.id).sort(), [ready.id, archived.id].sort());
});

// ---- 通報・その他 ----

test('通報の対象のレースは、レース API と同じ読める規則(組織限定は外の人 404)', { skip }, async () => {
  reset();
  const a = mkU(); const b = mkU(); const c = mkU();
  const org = h.mkOrg(a, b);
  const pub = await mkRace(a);
  const priv = await mkRace(a, { visibility: 'org' }, orgH(org));
  const report = (u, id, headers) => api('POST', '/api/reports', u, { targetType: 'race', targetId: id, reason: '不適切' }, headers);
  assert.equal((await report(c, pub.id)).status, 201);
  assert.equal((await report(b, priv.id, orgH(org))).status, 201);
  assert.equal((await report(c, priv.id)).status, 404);
});

test('動画の通報: 練習動画として読める人に加えて、公開レースに共有された動画は、そのレースを読める人なら誰でも通報できる。読めるレースに共有されていない動画は 404', { skip }, async () => {
  reset();
  const a = mkU(); const p = mkU(); const outsider = mkU(); const orgMate = mkU();
  const org = h.mkOrg(p); const orgA = h.mkOrg(a, orgMate);
  const pubRace = await mkRace(a);
  const orgRace = await mkRace(a, { visibility: 'org' }, orgH(orgA));
  await join(p, pubRace.id);
  const inPublic = mkVideo(org, p);
  const inOrgRace = mkVideo(org, p); // 組織限定のレースにだけ共有
  const notShared = mkVideo(org, p);
  await json(await api('POST', `/api/races/${pubRace.id}/videos`, p, { videoId: inPublic.id }), 201);
  h.races.shareVideo({ raceId: orgRace.id, videoId: inOrgRace.id, userId: p.user.id, now: state.now });
  const report = (u, videoId, headers) => api('POST', '/api/reports', u, { targetType: 'video', targetId: videoId, reason: '不適切' }, headers);
  const reports = (videoId) => Number(h.db.prepare("SELECT COUNT(*) AS n FROM reports WHERE target_type = 'video' AND target_id = ?").get(videoId).n);
  assert.equal((await report(outsider, inPublic.id)).status, 201); // 公開レースに共有された動画
  assert.equal(reports(inPublic.id), 1);
  assert.equal((await report(outsider, notShared.id)).status, 404); // どのレースにも共有されていない動画
  assert.equal((await report(outsider, inOrgRace.id)).status, 404); // 読めない組織限定レースにだけ共有された動画
  assert.equal((await report(orgMate, inOrgRace.id, orgH(orgA))).status, 201); // そのレースを読める人(組織の部員)
  assert.equal((await report(outsider, 'rv_nothing')).status, 404);
  assert.equal(reports(notShared.id) + reports(inOrgRace.id), 1);
  // 共有をやめると、読めなくなる
  assert.equal((await api('DELETE', `/api/races/${pubRace.id}/videos/${inPublic.id}`, p)).status, 204);
  assert.equal((await report(outsider, inPublic.id)).status, 404);
});

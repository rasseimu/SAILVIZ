// test/account-erase-api.test.js — 退会(DELETE /api/me)で本人のデータを消す(設計書 v2 §4.3)。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { startApi, skip, T0, clock } from './helpers/apiHarness.js';

const FAST = { N: 1024, r: 8, p: 3, keyLen: 32, saltLen: 16 };
const PW = 'pw-secret-1';
const GONE = '（退会済み）';
const DAY = '2026-10-26';
const orgH = (o) => ({ 'x-sailviz-org': o.id });
const refl = (extra = {}) => ({ text: '本文', people: [], practice: { startMs: T0 }, notes: {}, createdAt: T0, visibility: 'org', ...extra });

async function setup(extra = {}) {
  const h = await startApi({ authOptions: { now: () => clock, hashParams: FAST }, ...extra });
  const { hashPassword } = await import('../server/domain/password.js');
  const hash = await hashPassword(PW, FAST);
  const a = h.mkUser(); const b = h.mkUser();
  for (const u of [a, b]) h.accounts.updateUser(u.user.id, { passwordHash: hash });
  const org = h.mkOrg(b, a);
  const n = (sql, ...args) => Number(h.db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get(...args).n);
  const leave = async (u, status = 200) => {
    const r = await h.call('DELETE', '/api/me', u.tok, { password: PW });
    assert.equal(r.status, status, await r.text());
  };
  return { h, a, b, org, n, leave };
}

test('退会: 本人の記録(点列・チャンク・乗員・レース記録・個人の練習日)が消え、他人の記録は残る', { skip }, async () => {
  const { h, a, b, org, n, leave } = await setup();
  try {
    const mine = await h.recordFull(a, { visibility: 'org' }, orgH(org));
    const race = await h.recordFull(a, { kind: 'race' }, orgH(org));
    h.accounts.unlinkMember(org.id, a.user.id);
    const solo = await h.recordFull(a); // 組織なし = 本人の器
    h.accounts.linkMember({ orgId: org.id, userId: a.user.id, rosterId: null, now: clock });
    const other = await h.recordFull(b, { visibility: 'org' }, orgH(org));
    const open = '11111111-1111-4111-8111-111111111111'; // 送信の途中
    await h.call('POST', '/api/sessions', a.tok, { id: open, kind: 'practice', boatNo: '1', crew: [{ name: 'x' }], startedMs: T0 });
    assert.equal(n('practice_days WHERE owner_user_id = ?', a.user.id), 1);
    await leave(a);
    for (const id of [mine.s.id, race.s.id, solo.s.id, open]) {
      for (const t of ['rec_sessions WHERE id = ?', 'tracks WHERE session_id = ?', 'chunks WHERE session_id = ?', 'session_crew WHERE session_id = ?']) {
        assert.equal(n(t, id), 0, `${t} ${id}`);
      }
    }
    assert.equal(n('race_records WHERE owner_user_id = ?', a.user.id), 0);
    assert.equal(n('practice_days WHERE owner_user_id = ?', a.user.id), 0);
    assert.equal(n('tracks WHERE session_id = ?', other.s.id), 1);
    assert.equal(n('chunks WHERE session_id = ?', other.s.id), 2);
    const boats = await (await h.call('GET', `/api/orgs/${org.id}/practice/${DAY}/sessions`, b.tok)).text();
    assert.ok(!boats.includes(mine.s.id)); assert.ok(boats.includes(other.s.id));
  } finally { await h.close(); }
});

test('退会: 他人の乗員欄の本人だけ「（退会済み）」になり、ほかの乗員は変わらない', { skip }, async () => {
  const { h, a, b, org, leave } = await setup();
  try {
    const { s } = await h.recordFull(b, { visibility: 'org', crew: [
      { role: 'helm', userId: b.user.id, name: b.user.name }, { role: 'crew', userId: a.user.id, name: '本人の名前' }, { role: 'crew', name: '手入力の人' }] }, orgH(org));
    await leave(a);
    assert.deepEqual(h.sessions.crewOf(s.id), [
      { role: 'helm', userId: b.user.id, name: b.user.name }, { role: 'crew', userId: null, name: GONE }, { role: 'crew', userId: null, name: '手入力の人' }]);
  } finally { await h.close(); }
});

test('退会: 反省・進捗・その反省へのコメント・ロードマップが消える。他人の反省と、そこへの本人のコメントは名前だけ外して残る', { skip }, async () => {
  const { h, a, b, org, n, leave } = await setup();
  try {
    for (const [u, id] of [[a, 'refl_a'], [b, 'refl_b']]) {
      assert.equal((await h.call('PUT', `/api/me/reflections/${id}`, u.tok, refl(), orgH(org))).status, 200);
      for (const w of [a, b]) assert.equal((await h.call('POST', `/api/reflections/${id}/comments`, w.tok, { field: 'issue', text: `c-${w.user.name}` }, orgH(org))).status, 201);
      assert.equal((await h.call('PUT', '/api/me/roadmap', u.tok, { goal: 'g', milestones: [] }, orgH(org))).status, 200);
    }
    await leave(a);
    assert.equal(n("reflections WHERE json_extract(body,'$.id') = 'refl_a'"), 0);
    assert.equal(n("reflection_progress WHERE reflection_id = 'refl_a'"), 0);
    assert.equal(n("reflection_comments WHERE reflection_id = 'refl_a'"), 0);
    assert.equal(n('roadmaps WHERE user_id = ?', a.user.id), 0);
    assert.equal(n('roadmaps WHERE user_id = ?', b.user.id), 1);
    assert.equal(n("reflections WHERE json_extract(body,'$.id') = 'refl_b'"), 1);
    const rows = h.db.prepare("SELECT text, extra, author_user_id FROM reflection_comments WHERE reflection_id = 'refl_b' ORDER BY id").all();
    assert.equal(rows.length, 2);
    const mine = rows.find((r) => r.text === `c-${a.user.name}`); const theirs = rows.find((r) => r !== mine);
    assert.ok(!mine.extra.includes(a.user.name)); assert.equal(JSON.parse(mine.extra).author, GONE);
    assert.equal(JSON.parse(theirs.extra).author, b.user.name);
  } finally { await h.close(); }
});

test('退会: 名前の一致だけでは消さない。他人の名前に変えて退会しても、その名前の反省・ロードマップは残る', { skip }, async () => {
  const { h, a, org, n, leave } = await setup();
  try {
    const victim = '部員でない人';
    const day = h.repo.createProject({ practiceDate: T0, tracks: [], reflections: [{ id: 'w1', text: 'x', people: [victim] }] }, { name: 'p1', orgId: org.id });
    h.repo.writeOverlay('roadmap', { [victim]: { goal: 'z' } }, { orgId: org.id });
    assert.equal((await h.call('PATCH', '/api/me', a.tok, { name: victim })).status, 200);
    await h.call('PUT', '/api/me/reflections/refl_own', a.tok, refl({ people: [victim] }), orgH(org)); // 自分の反省で名前を騙っても同じ
    await leave(a);
    assert.equal(n('reflections WHERE practice_day_id = ?', day.id), 1);
    assert.equal(n("reflections WHERE json_extract(body,'$.id') = 'refl_own'"), 0);
    assert.equal(n('roadmaps WHERE legacy_name = ?', victim), 1);
  } finally { await h.close(); }
});

test('退会: 旧名簿の名前で結び付いた部の旧データは、消さずに結び付ける前へ戻す。本人がアプリで書いたものは消える', { skip }, async () => {
  const { h, a, org, n, leave } = await setup();
  try {
    const pd = h.repo.createProject({ practiceDate: T0, tracks: [{ id: 't', name: '1', points: [{ t: 1, lat: 1, lon: 1 }] }], reflections: [{ id: 'old', text: 'x', people: ['旧一郎'] }] }, { name: 'p1', orgId: org.id });
    h.db.prepare("UPDATE rec_sessions SET legacy_owner_name = '旧一郎'").run();
    h.repo.writeOverlay('roadmap', { 旧一郎: { goal: 'z' } }, { orgId: org.id });
    h.repo.writeOverlay('progress', { old: { issueStage: 1 } });
    assert.deepEqual(h.accounts.reattachLegacy({ orgId: org.id, userId: a.user.id, legacyName: '旧一郎' }), { reflections: 1, sessions: 1, roadmaps: 1 });
    await h.call('PUT', '/api/me/reflections/refl_new', a.tok, refl(), orgH(org));
    await leave(a);
    assert.equal(n('reflections WHERE practice_day_id = ? AND author_user_id IS NULL', pd.id), 1);
    assert.equal(n('tracks'), 1); assert.equal(n('rec_sessions WHERE owner_user_id IS NULL'), 1);
    assert.equal(n('roadmaps WHERE user_id IS NULL'), 1); assert.equal(n('reflection_progress'), 1);
    assert.equal(n("reflections WHERE json_extract(body,'$.id') = 'refl_new'"), 0);
  } finally { await h.close(); }
});

test('退会: 結び付いた旧ロードマップも、本人がアプリで書き換えていれば消える', { skip }, async () => {
  const { h, a, org, n, leave } = await setup();
  try {
    h.repo.writeOverlay('roadmap', { 旧一郎: { goal: 'z' } }, { orgId: org.id });
    h.accounts.reattachLegacy({ orgId: org.id, userId: a.user.id, legacyName: '旧一郎' });
    for (const goal of ['1回目', '2回目']) await h.call('PUT', '/api/me/roadmap', a.tok, { goal, milestones: [] }, orgH(org));
    assert.equal(n('roadmaps'), 1);
    assert.equal((await (await h.call('GET', '/api/me/roadmap', a.tok)).json()).goal, '2回目');
    await leave(a);
    assert.equal(n('roadmaps'), 0);
  } finally { await h.close(); }
});

test('退会の前に読んだ進捗・ロードマップを Web から保存しても、消えたものと名前は戻らない', { skip }, async () => {
  const { h, a, b, org, n, leave } = await setup();
  try {
    for (const [u, id] of [[a, 'refl_a'], [b, 'refl_b']]) {
      await h.call('PUT', `/api/me/reflections/${id}`, u.tok, refl(), orgH(org));
      await h.call('PUT', `/api/reflections/${id}/progress`, u.tok, { text: '進捗' }, orgH(org));
    }
    await h.call('POST', '/api/reflections/refl_b/comments', a.tok, { field: 'issue', text: 'c' }, orgH(org));
    await h.call('PUT', '/api/me/roadmap', a.tok, { goal: 'g', milestones: [] }, orgH(org));
    const progress = await (await h.call('GET', '/api/overlays/progress', b.tok, undefined, orgH(org))).json();
    const roadmap = await (await h.call('GET', '/api/overlays/roadmap', b.tok, undefined, orgH(org))).json();
    assert.ok(progress.refl_a && JSON.stringify(progress.refl_b).includes(a.user.name) && roadmap[a.user.name]);
    await leave(a);
    h.db.prepare('UPDATE erased_keys SET erased_at = ?').run(Date.now()); // repo は実時計(API の時計は固定)
    assert.equal((await h.call('PUT', '/api/overlays/progress', b.tok, progress, orgH(org))).status, 200);
    assert.equal((await h.call('PUT', '/api/overlays/roadmap', b.tok, { ...roadmap, 新しい人: { goal: 'n' } }, orgH(org))).status, 200);
    h.repo.writeOverlay('progress', progress); // 共有ログインの経路(絞り込みなし)
    assert.equal(n("reflection_progress WHERE reflection_id = 'refl_a'"), 0);
    assert.equal(n("reflection_progress WHERE reflection_id = 'refl_b'"), 1);
    const c = h.db.prepare("SELECT extra FROM reflection_comments WHERE reflection_id = 'refl_b'").get();
    assert.equal(JSON.parse(c.extra).author, GONE);
    assert.equal(n('roadmaps WHERE legacy_name = ?', a.user.name), 0);
    assert.equal(n("roadmaps WHERE legacy_name = '新しい人'"), 1);
    // 7 日を過ぎたら、同じ名前のロードマップを Web で作れる。
    h.db.prepare('UPDATE erased_keys SET erased_at = ?').run(Date.now() - 8 * 86400000);
    h.repo.writeOverlay('roadmap', { [a.user.name]: { goal: '別の人' } }, { orgId: org.id, scopeOrgId: org.id });
    assert.equal(n('roadmaps WHERE legacy_name = ?', a.user.name), 1);
    assert.ok(!JSON.stringify(h.db.prepare('SELECT * FROM erased_keys').all()).includes(a.user.name));
  } finally { await h.close(); }
});

test('退会: 消えた記録を指す動画の撮影対象は外れ、保存済みのサマリも消える', { skip }, async () => {
  const { h, a, b, org, leave } = await setup();
  try {
    const { s, fin } = await h.recordFull(a, { visibility: 'org' }, orgH(org));
    const keep = await h.recordFull(b, { visibility: 'org' }, orgH(org));
    const pd = fin.attachedTo.id;
    h.db.prepare("UPDATE practice_days SET web_state = json_set(web_state, '$.daySummary', json('{\"boats\":[1]}')) WHERE id = ?").run(pd);
    const mk = (id, o) => h.videos.create({ id, orgId: org.id, practiceDate: DAY, uploaderUserId: b.user.id, originalName: id, recordedAt: T0, durationS: 5, sizeBytes: 1, status: 'ready', createdAt: 1, ...o });
    mk('v1', { targetSessionId: s.id, filmedFromSessionId: s.id, targetConfidence: 'high', targetSource: 'manual', alsoInShot: [s.id, keep.s.id] });
    mk('v2', { targetSessionId: keep.s.id, targetConfidence: 'high', targetSource: 'manual', alsoInShot: [s.id] });
    await leave(a);
    const v1 = h.videos.get('v1'); const v2 = h.videos.get('v2');
    assert.deepEqual([v1.targetSessionId, v1.filmedFromSessionId, v1.targetConfidence, v1.targetSource], [null, null, 'none', 'auto']);
    assert.ok(!v1.alsoInShot.includes(s.id));
    assert.deepEqual([v2.targetSessionId, v2.targetSource, v2.alsoInShot], [keep.s.id, 'manual', []]);
    const day = h.db.prepare('SELECT web_state FROM practice_days WHERE id = ?').get(pd);
    assert.equal(JSON.parse(day.web_state).daySummary, undefined);
  } finally { await h.close(); }
});

test('退会の前に開いた古い Web 画面から保存しても、消えた記録と反省は戻らない', { skip }, async () => {
  const { h, a, org, n, leave } = await setup();
  try {
    const { s, fin } = await h.recordFull(a, { visibility: 'org' }, orgH(org));
    await h.call('PUT', '/api/me/reflections/refl_a', a.tok, refl(), orgH(org));
    const id = fin.attachedTo.id;
    const stale = h.repo.readProject(id);
    assert.equal(stale.tracks[0].source.sessionId, s.id);
    stale.tracks.push({ ...stale.tracks[0], id: 'web', points: [{ t: 1, lat: 1, lon: 1 }], source: { importId: 'imp' } });
    await leave(a);
    h.repo.writeProject(id, stale, { managedReflection: () => true });
    const now = h.repo.readProject(id);
    assert.deepEqual(now.tracks.map((t) => t.id), ['web'], 'Web で足した軌跡だけ入る');
    assert.equal(now.reflections.length, 0);
    assert.equal(n('tracks WHERE session_id = ?', s.id), 0);
  } finally { await h.close(); }
});

test('練習を消すと点列のチャンクと乗員も消える', { skip }, async () => {
  const { h, a, org, n } = await setup();
  try {
    const { s, fin } = await h.recordFull(a, { visibility: 'org' }, orgH(org));
    h.repo.deleteProject(fin.attachedTo.id);
    assert.equal(n('chunks WHERE session_id = ?', s.id), 0);
    assert.equal(n('session_crew WHERE session_id = ?', s.id), 0);
  } finally { await h.close(); }
});

test('退会: メール確認・再設定の行に残るアドレスも消える', { skip }, async () => {
  const { h, a, n, leave } = await setup();
  try {
    h.accounts.createEmailToken({ userId: a.user.id, purpose: 'verify', tokenHash: 'th', newEmail: 'private@example.test', expiresAt: 9e15 });
    await leave(a);
    assert.equal(n('email_tokens WHERE new_email IS NOT NULL'), 0);
  } finally { await h.close(); }
});

test('退会の途中で失敗したら、本人のデータも全部戻る', { skip }, async () => {
  const { h, a, org, n, leave } = await setup({ videos: new Proxy({}, { get: (_t, k) => (k === 'releaseUploader' ? () => { throw new Error('boom'); } : () => []) }) });
  const ce = console.error; console.error = () => {};
  try {
    const { s } = await h.recordFull(a, { visibility: 'org' }, orgH(org));
    await h.call('PUT', '/api/me/reflections/refl_a', a.tok, refl(), orgH(org));
    await h.call('POST', '/api/me/events', a.tok, { name: '全日本', eventDate: '2027-08-01' });
    h.db.prepare("INSERT INTO comments (id, target_type, target_id, text, author_user_id, created_at, updated_at) VALUES ('c_a', 'session', ?, 't', ?, 1, 1)").run(s.id, a.user.id);
    await leave(a, 500);
    assert.equal(n('user_events WHERE user_id = ?', a.user.id), 1);
    assert.equal(n('comments WHERE author_user_id = ?', a.user.id), 1);
    assert.equal(n('tracks WHERE session_id = ?', s.id), 1);
    assert.equal(n('chunks WHERE session_id = ?', s.id), 2);
    assert.equal(n('reflections WHERE author_user_id = ?', a.user.id), 1);
    assert.equal(h.sessions.crewOf(s.id)[0].name, a.user.name);
  } finally { console.error = ce; await h.close(); }
});

test('他人の反省へのコメントの送信中に退会したら 401 で残らない', { skip }, async () => {
  const { h, a, b, org, n, leave } = await setup();
  try {
    await h.call('PUT', '/api/me/reflections/refl_b', b.tok, refl(), orgH(org));
    const st = await slow(h, 'POST', '/api/reflections/refl_b/comments', a.tok, JSON.stringify({ field: 'issue', text: 'c' }), () => leave(a), orgH(org));
    assert.equal(st, 401); assert.equal(n('reflection_comments'), 0);
  } finally { await h.close(); }
});

// 本文を半分だけ送って止め、その間に退会させてから残りを送る。
const slow = (h, method, path, tok, body, mid, headers = {}) => new Promise((resolve, reject) => {
  const r = request(`${h.base}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}`, ...headers } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
  r.on('error', reject);
  r.write(body.slice(0, 1));
  setTimeout(() => { mid().then(() => r.end(body.slice(1)), reject); }, 60);
});
test('送信の途中で退会したら、その書き込みは 401 で何も残さない', { skip }, async () => {
  const cases = [
    ['POST', '/api/sessions', JSON.stringify({ id: 'sess_race_1', kind: 'practice', boatNo: '1', crew: [{ name: 'x' }], startedMs: T0 })],
    ['PUT', '/api/sessions/sess_open_1/chunks/0', 'time,latitude,longitude\n1,2,3\n'],
    ['POST', '/api/sessions/sess_open_1/finalize', JSON.stringify({ endedMs: T0, chunkCount: 1 })],
    ['PATCH', '/api/sessions/sess_open_1', JSON.stringify({ boatNo: '9' })],
    ['PUT', '/api/me/reflections/refl_race', JSON.stringify(refl())],
    ['PUT', '/api/me/roadmap', JSON.stringify({ goal: 'g', milestones: [] })],
    ['PUT', '/api/me/roadmap', JSON.stringify({ goal: 'g', milestones: [], goalStartDate: '2027-04-05', goalWeeks: 8 })],
    ['POST', '/api/me/events', JSON.stringify({ name: '全日本', eventDate: '2027-08-01', pinned: true })],
    ['PATCH', '/api/me/events/ev_own', JSON.stringify({ name: '改名' })],
    ['POST', '/api/study-comments', JSON.stringify({ videoName: 'v', videoSize: 1, positionMs: 0, text: 't' })],
  ];
  for (const [method, path, body] of cases) {
    const { h, a, n, leave } = await setup();
    try {
      await h.call('POST', '/api/sessions', a.tok, { id: 'sess_open_1', kind: 'practice', boatNo: '1', crew: [{ name: 'x' }], startedMs: T0 });
      h.db.prepare("INSERT INTO user_events (id, user_id, name, event_date, created_at, updated_at) VALUES ('ev_own', ?, '全日本', '2027-08-01', 1, 1)").run(a.user.id);
      assert.equal(await slow(h, method, path, a.tok, body, () => leave(a)), 401, `${method} ${path}`);
      for (const t of ['rec_sessions', 'chunks', 'reflections', 'roadmaps', 'practice_days', 'video_comments', 'user_events']) assert.equal(n(t), 0, `${path} ${t}`);
    } finally { await h.close(); }
  }
});

// ---- 016 の表(大会・コメント・レース・共有・通報)----
const put = (db, table, r) => {
  const ks = Object.keys(r);
  db.prepare(`INSERT INTO ${table} (${ks.join(', ')}) VALUES (${ks.map(() => '?').join(', ')})`).run(...ks.map((k) => r[k]));
};
const cmt = (db, id, over) => put(db, 'comments', { id, org_id: null, target_type: 'day', target_id: 'x', text: 't', author_user_id: 'x', created_at: 1, updated_at: 1, ...over });
const shr = (db, id, over) => put(db, 'practice_shares', { id, token: `tok_${id}`, practice_day_id: 'x', created_by_user_id: 'x', scope: 'own', permission: 'view', created_at: 1, ...over });
const grant = (db, share_id, user_id) => put(db, 'practice_share_grants', { share_id, user_id, granted_at: 1 });
const race = (db, id, over = {}) => put(db, 'races', { id, name: `レース${id}`, starts_at: 1, visibility: 'org', created_at: 1, updated_at: 1, ...over });
const entry = (db, id, over) => put(db, 'race_entries', { id, race_id: 'x', user_id: 'x', boat_no: '1', joined_at: 1, ...over });
const point = (db, entry_id) => put(db, 'race_live_points', { entry_id, t: 1, lat: 35, lon: 139 });
const pen = (db, id, over) => put(db, 'race_penalties', { id, race_id: 'x', entry_id: 'x', kind: 'turn360', source: 'auto', created_at: 1, ...over });

test('退会: 016 の表の本人の行(大会・参加・位置・ペナルティ・コメント・共有・許可・動画の共有)が消え、他人の行は残る', { skip }, async () => {
  const { h, a, b, org, n, leave } = await setup();
  const db = h.db;
  try {
    const A = a.user.id; const B = b.user.id;
    h.accounts.updateUser(A, { accountKind: 'coach' });
    h.accounts.updateUser(B, { accountKind: 'player' });
    // 記録: a の組織の記録・組織なし(個人の練習日)の記録、b の組織の記録
    const mine = await h.recordFull(a, { visibility: 'org' }, orgH(org));
    h.accounts.unlinkMember(org.id, A);
    const solo = await h.recordFull(a);
    h.accounts.linkMember({ orgId: org.id, userId: A, rosterId: null, now: clock });
    const other = await h.recordFull(b, { visibility: 'org' }, orgH(org));
    const dayOf = (sid) => db.prepare('SELECT practice_day_id AS d FROM rec_sessions WHERE id = ?').get(sid).d;
    const orgDay = dayOf(mine.s.id); const soloDay = dayOf(solo.s.id);
    assert.equal(dayOf(other.s.id), orgDay); assert.notEqual(soloDay, orgDay);
    assert.equal(db.prepare('SELECT owner_user_id AS o, org_id FROM practice_days WHERE id = ?').get(soloDay).o, A);

    // ロードマップ(期間つき)と大会
    await h.call('PUT', '/api/me/roadmap', a.tok, { goal: 'g', milestones: [], goalStartDate: '2027-04-05', goalWeeks: 8 }, orgH(org));
    await h.call('PUT', '/api/me/roadmap', b.tok, { goal: 'g', milestones: [], goalStartDate: '2027-05-05', goalWeeks: 9 }, orgH(org));
    for (const [u, name] of [[a, '全日本'], [a, '春の大会'], [b, 'B の大会']]) {
      assert.equal((await h.call('POST', '/api/me/events', u.tok, { name, eventDate: '2027-08-01', pinned: name === '全日本' || name === 'B の大会' })).status, 201);
    }
    assert.equal(n('user_events'), 3);

    // レース: a が作った・b が作った。参加(位置・ペナルティつき)
    race(db, 'ra', { created_by_user_id: A, org_id: org.id }); race(db, 'rb', { created_by_user_id: B, visibility: 'public' });
    entry(db, 'e_a1', { race_id: 'ra', user_id: A, session_id: mine.s.id }); entry(db, 'e_a2', { race_id: 'rb', user_id: A, session_id: solo.s.id });
    entry(db, 'e_b1', { race_id: 'ra', user_id: B, session_id: other.s.id });
    entry(db, 'e_b2', { race_id: 'rb', user_id: B, session_id: solo.s.id }); // b の参加が、a の(消える)記録を指している
    for (const e of ['e_a1', 'e_a2', 'e_b1', 'e_b2']) point(db, e);
    pen(db, 'p_a1', { race_id: 'ra', entry_id: 'e_a1' }); pen(db, 'p_a2', { race_id: 'rb', entry_id: 'e_a2', source: 'manual' });
    pen(db, 'p_b1', { race_id: 'ra', entry_id: 'e_b1' });
    put(db, 'race_videos', { race_id: 'ra', video_id: 'v1', shared_by_user_id: A, shared_at: 1 });
    put(db, 'race_videos', { race_id: 'ra', video_id: 'v2', shared_by_user_id: B, shared_at: 1 });
    put(db, 'race_videos', { race_id: 'rb', video_id: 'v1', shared_by_user_id: B, shared_at: 1 });

    // コメント: 本人が書いた(どこでも)・消える記録/個人の練習日につく(誰が書いても)・残るもの
    cmt(db, 'c_a_orgday', { target_type: 'day', target_id: orgDay, author_user_id: A, org_id: org.id });
    cmt(db, 'c_a_other_session', { target_type: 'session', target_id: other.s.id, author_user_id: A, position_ms: 0, tag: 'good' });
    cmt(db, 'c_a_video', { target_type: 'video', target_id: 'v9', author_user_id: A, position_ms: 5 });
    cmt(db, 'c_b_on_mine', { target_type: 'session', target_id: mine.s.id, author_user_id: B });
    cmt(db, 'c_b_on_solo', { target_type: 'session', target_id: solo.s.id, author_user_id: B });
    cmt(db, 'c_b_on_soloday', { target_type: 'day', target_id: soloDay, author_user_id: B });
    cmt(db, 'c_b_orgday', { target_type: 'day', target_id: orgDay, author_user_id: B, org_id: org.id });
    cmt(db, 'c_b_other_session', { target_type: 'session', target_id: other.s.id, author_user_id: B });
    cmt(db, 'c_b_video', { target_type: 'video', target_id: 'v9', author_user_id: B });
    cmt(db, 'c_b_video_a_sessionid', { target_type: 'video', target_id: mine.s.id, author_user_id: B }); // 種類が video なら、同じ文字の ID でも別物(消えない)

    // 共有: 本人が作った・個人の練習日の・他人の。許可は本人の分・消える共有の分
    shr(db, 's_a_orgday', { practice_day_id: orgDay, created_by_user_id: A, scope: 'team', permission: 'comment' });
    shr(db, 's_b_on_soloday', { practice_day_id: soloDay, created_by_user_id: B });
    shr(db, 's_b_orgday', { practice_day_id: orgDay, created_by_user_id: B, scope: 'team' });
    shr(db, 's_b_other', { practice_day_id: dayOf(other.s.id), created_by_user_id: B, revoked_at: 5 });
    grant(db, 's_a_orgday', B); grant(db, 's_b_on_soloday', B); grant(db, 's_b_on_soloday', A);
    grant(db, 's_b_orgday', A); grant(db, 's_b_orgday', B); grant(db, 's_b_other', A);

    // 通報
    put(db, 'reports', { id: 'rp_a', target_type: 'race', target_id: 'rb', reporter_user_id: A, reason: '理由A', created_at: 1 });
    put(db, 'reports', { id: 'rp_b', target_type: 'comment', target_id: 'c_a_orgday', reporter_user_id: B, reason: '理由B', created_at: 2 });
    put(db, 'reports', { id: 'rp_anon', target_type: 'video', target_id: 'v9', reporter_user_id: null, reason: '理由C', created_at: 3 });

    await leave(a);

    const ids = (sql) => db.prepare(sql).all().map((r) => r.id).sort();
    assert.deepEqual(ids('SELECT id FROM user_events WHERE user_id = ?'.replace('?', `'${A}'`)), []);
    assert.equal(n('user_events WHERE user_id = ?', B), 1);
    assert.deepEqual({ ...db.prepare('SELECT name, pinned FROM user_events WHERE user_id = ?').get(B) }, { name: 'B の大会', pinned: 1 });
    // ロードマップ(期間も)
    assert.equal(n('roadmaps WHERE user_id = ?', A), 0);
    assert.deepEqual({ ...db.prepare('SELECT goal_start_date AS s, goal_weeks AS w FROM roadmaps WHERE user_id = ?').get(B) }, { s: '2027-05-05', w: 9 });
    // 立場も消える
    assert.equal(db.prepare('SELECT account_kind FROM users WHERE id = ?').get(A).account_kind, null);
    assert.equal(db.prepare('SELECT account_kind FROM users WHERE id = ?').get(B).account_kind, 'player');

    // 参加: 本人の分は位置・ペナルティごと消える。b の分は残る(b の参加が指していた消える記録は外れる)
    assert.deepEqual(ids('SELECT id FROM race_entries'), ['e_b1', 'e_b2']);
    assert.deepEqual(db.prepare("SELECT id, session_id FROM race_entries ORDER BY id").all().map((r) => ({ ...r })), [{ id: 'e_b1', session_id: other.s.id }, { id: 'e_b2', session_id: null }]);
    assert.deepEqual(db.prepare('SELECT entry_id FROM race_live_points ORDER BY entry_id').all().map((r) => r.entry_id), ['e_b1', 'e_b2']);
    assert.deepEqual(ids('SELECT id FROM race_penalties'), ['p_b1']);
    assert.deepEqual(db.prepare('SELECT race_id, video_id FROM race_videos ORDER BY race_id, video_id').all().map((r) => `${r.race_id}/${r.video_id}`), ['ra/v2', 'rb/v1']);
    // レースは残り、作った人だけ外れる
    assert.deepEqual(db.prepare('SELECT id, created_by_user_id AS c FROM races ORDER BY id').all().map((r) => ({ ...r })), [{ id: 'ra', c: null }, { id: 'rb', c: B }]);

    // コメント
    assert.deepEqual(ids('SELECT id FROM comments'), ['c_b_orgday', 'c_b_other_session', 'c_b_video', 'c_b_video_a_sessionid']);
    // 共有と許可
    assert.deepEqual(ids('SELECT id FROM practice_shares'), ['s_b_orgday', 's_b_other']);
    assert.deepEqual(db.prepare('SELECT share_id, user_id FROM practice_share_grants ORDER BY share_id, user_id').all().map((r) => `${r.share_id}/${r.user_id === B ? 'B' : r.user_id === A ? 'A' : '?'}`), ['s_b_orgday/B']);
    // 通報は残り、通報した人だけ外れる
    assert.deepEqual(db.prepare('SELECT id, reporter_user_id AS r, reason FROM reports ORDER BY id').all().map((r) => ({ ...r })), [
      { id: 'rp_a', r: null, reason: '理由A' }, { id: 'rp_anon', r: null, reason: '理由C' }, { id: 'rp_b', r: B, reason: '理由B' }]);
    // 個人の練習日・記録そのものは消えている(消える先を指すものを消す前提)
    assert.equal(n('practice_days WHERE id = ?', soloDay), 0);
    assert.equal(n('rec_sessions WHERE id IN (?, ?)', mine.s.id, solo.s.id), 0);
    assert.equal(n('rec_sessions WHERE id = ?', other.s.id), 1);
  } finally { await h.close(); }
});

test('退会: 016 の表に本人の行が無くても退会できる。ほかの人のデータには触らない', { skip }, async () => {
  const { h, a, b, org, n, leave } = await setup();
  try {
    const { s } = await h.recordFull(b, { visibility: 'org' }, orgH(org));
    const day = h.db.prepare('SELECT practice_day_id AS d FROM rec_sessions WHERE id = ?').get(s.id).d;
    await h.call('POST', '/api/me/events', b.tok, { name: 'B', eventDate: '2027-08-01' });
    cmt(h.db, 'c1', { target_type: 'day', target_id: day, author_user_id: b.user.id });
    shr(h.db, 's1', { practice_day_id: day, created_by_user_id: b.user.id }); grant(h.db, 's1', b.user.id);
    race(h.db, 'r1', { created_by_user_id: b.user.id }); entry(h.db, 'e1', { race_id: 'r1', user_id: b.user.id, session_id: s.id }); point(h.db, 'e1'); pen(h.db, 'p1', { race_id: 'r1', entry_id: 'e1' });
    put(h.db, 'reports', { id: 'rp1', target_type: 'race', target_id: 'r1', reporter_user_id: b.user.id, reason: 'x', created_at: 1 });
    await leave(a);
    for (const t of ['user_events', 'comments', 'practice_shares', 'practice_share_grants', 'races', 'race_entries', 'race_live_points', 'race_penalties', 'reports']) assert.equal(n(t), 1, t);
    assert.equal(n('races WHERE created_by_user_id = ?', b.user.id), 1);
    assert.equal(n('reports WHERE reporter_user_id = ?', b.user.id), 1);
  } finally { await h.close(); }
});

test('組織の目標の送信中に退会したら 401 で何も残さない', { skip }, async () => {
  const { h, b, org, n, leave } = await setup(); // b は組織の管理者
  try {
    const st = await slow(h, 'PUT', `/api/orgs/${org.id}/goal`, b.tok, JSON.stringify({ goal: '退会する人の目標', startDate: '2027-04-05', weeks: 8 }), () => leave(b));
    assert.equal(st, 401);
    assert.equal(h.db.prepare('SELECT goal FROM orgs WHERE id = ?').get(org.id).goal, null);
    assert.equal(n('user_events'), 0);
  } finally { await h.close(); }
});

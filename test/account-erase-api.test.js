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

test('練習を消すと点列のチャンクと乗員も消える。以前の削除で残ったチャンクは、乗員の本人の退会で消える', { skip }, async () => {
  const { h, a, b, org, n, leave } = await setup();
  try {
    const { s, fin } = await h.recordFull(a, { visibility: 'org' }, orgH(org));
    h.repo.deleteProject(fin.attachedTo.id);
    assert.equal(n('chunks WHERE session_id = ?', s.id), 0);
    assert.equal(n('session_crew WHERE session_id = ?', s.id), 0);
    const old = await h.recordFull(a, {}, orgH(org)); const others = await h.recordFull(b, {}, orgH(org));
    h.db.prepare('DELETE FROM rec_sessions').run();
    await leave(a);
    assert.equal(n('chunks WHERE session_id = ?', old.s.id), 0);
    assert.equal(n('chunks WHERE session_id = ?', others.s.id), 2);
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
    await leave(a, 500);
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
    ['POST', '/api/study-comments', JSON.stringify({ videoName: 'v', videoSize: 1, positionMs: 0, text: 't' })],
  ];
  for (const [method, path, body] of cases) {
    const { h, a, n, leave } = await setup();
    try {
      await h.call('POST', '/api/sessions', a.tok, { id: 'sess_open_1', kind: 'practice', boatNo: '1', crew: [{ name: 'x' }], startedMs: T0 });
      assert.equal(await slow(h, method, path, a.tok, body, () => leave(a)), 401, `${method} ${path}`);
      for (const t of ['rec_sessions', 'chunks', 'reflections', 'roadmaps', 'practice_days', 'video_comments']) assert.equal(n(t), 0, `${path} ${t}`);
    } finally { await h.close(); }
  }
});

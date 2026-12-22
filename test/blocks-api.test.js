// test/blocks-api.test.js — ブロック API(/api/blocks): 作る・一覧・解除。作成者の割り出しと、作れない条件。合成データのみ。
// 隠す側(コメント・動画・レースが一覧・詳細・再生から消える)は test/blocks-hide.test.js。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, clock } from './helpers/apiHarness.js';

const state = { now: clock };
let h;
before(async () => { if (!skip) h = await startApi({ authOptions: { now: () => state.now } }); });
after(async () => { if (h) await h.close(); });

const orgH = (org) => ({ 'x-sailviz-org': org.id });
const api = (method, p, u, body, headers) => h.call(method, p, u?.tok, body, headers);
const json = async (r, status) => { assert.equal(r.status, status, `status ${r.status} ${await r.clone().text()}`); return r.json(); };
const block = (u, targetType, targetId, headers) => api('POST', '/api/blocks', u, { targetType, targetId }, headers);
const rows = () => h.db.prepare('SELECT * FROM user_blocks ORDER BY rowid').all().map((r) => ({ ...r }));
const n = () => rows().length;

let rseq = 0;
const mkRace = (over = {}) => {
  rseq += 1;
  const r = { id: `blkrace_${rseq}`, name: 'テスト大会', starts_at: 1, visibility: 'public', org_id: null, created_at: 1, updated_at: 1, ...over };
  const ks = Object.keys(r);
  h.db.prepare(`INSERT INTO races (${ks.join(', ')}) VALUES (${ks.map(() => '?').join(', ')})`).run(...ks.map((k) => r[k]));
  return r.id;
};
let vseq = 0;
const mkVideo = (org, uploaderId, over = {}) => {
  vseq += 1;
  return h.videos.create({
    id: `blkvid_${vseq}`, orgId: org.id, practiceDate: '2026-10-26', uploaderUserId: uploaderId, originalName: `b${vseq}.mov`,
    recordedAt: 9_000 + vseq, durationS: 60, sizeBytes: 100, storage: 'r2', r2Key: `videos/${org.id}/b${vseq}.mp4`, status: 'ready', createdAt: 0, ...over,
  });
};
const dayComment = async (u, org, dayId, text = '練習日へ') => (await json(await api('POST', '/api/comments', u, { targetType: 'day', targetId: dayId, text }, orgH(org)), 201)).id;
const SECRETS = (...users) => [...users.flatMap((u) => [u.user.id, u.user.email]), '@example.test'];
const assertNoLeak = (body, users) => {
  const text = JSON.stringify(body);
  for (const s of SECRETS(...users)) assert.ok(!text.includes(s), `応答に ${s} が出ている`);
};

// a(ブロックする人)・b(作者)・c(組織の外)。a・b は同じ組織。
async function scene() {
  const a = h.mkUser(); const b = h.mkUser(); const c = h.mkUser();
  const org = h.mkOrg(a, b);
  return { a, b, c, org };
}

const RACE_LABEL = 'レースの作成者';
const VIDEO_LABEL = '動画の投稿者';

test('POST /api/blocks: レース(組織限定)の作者をブロックして 201。応答は { block: { id, displayName, createdAt } } だけで、userId・メールを出さない', { skip }, async () => {
  const { a, b, org } = await scene();
  const race = mkRace({ visibility: 'org', org_id: org.id, created_by_user_id: b.user.id });
  state.now = clock + 5;
  const body = await json(await block(a, 'race', race), 201);
  assert.deepEqual(Object.keys(body), ['block']);
  assert.deepEqual(Object.keys(body.block).sort(), ['createdAt', 'displayName', 'id']);
  assert.match(body.block.id, /^bl_[0-9a-f]{24}$/);
  assert.equal(body.block.displayName, b.user.name);
  assert.equal(body.block.createdAt, clock + 5);
  assertNoLeak(body, [a, b]);
  assert.equal(body.block.id.includes(b.user.id), false);
  assert.deepEqual(rows().filter((r) => r.blocker_user_id === a.user.id).map((r) => [r.blocked_user_id, r.created_at]), [[b.user.id, clock + 5]]);
});

test('POST /api/blocks: 同じ人をもう一度(別の対象でも)ブロックしたら 200 で同じ id。行は 1 件のまま', { skip }, async () => {
  const { a, b, org } = await scene();
  const race = mkRace({ visibility: 'org', org_id: org.id, created_by_user_id: b.user.id });
  const video = mkVideo(org, b.user.id);
  const first = await json(await block(a, 'race', race), 201);
  const again = await json(await block(a, 'race', race), 200);
  const viaVideo = await json(await block(a, 'video', video.id, orgH(org)), 200);
  assert.deepEqual(again, first);
  assert.deepEqual(viaVideo, first);
  assert.equal(first.block.displayName, b.user.name);
  assert.equal(rows().filter((r) => r.blocker_user_id === a.user.id).length, 1);
});

test('名前: 全体公開のレースから作ったブロックは、作った人のアカウント名を出さない(201・同じ対象の 200・一覧のどれも)。レースの API が作成者の名前を出さないのと同じ', { skip }, async () => {
  const { a, b } = await scene();
  const pub = mkRace({ visibility: 'public', created_by_user_id: b.user.id });
  const first = await json(await block(a, 'race', pub), 201);
  assert.deepEqual(Object.keys(first.block).sort(), ['createdAt', 'displayName', 'id']);
  assert.equal(first.block.displayName, RACE_LABEL);
  const again = await json(await block(a, 'race', pub), 200);
  assert.deepEqual(again, first);
  const list = await json(await api('GET', '/api/blocks', a), 200);
  assert.deepEqual(list, { blocks: [first.block] });
  for (const body of [first, again, list]) {
    assert.ok(!JSON.stringify(body).includes(b.user.name), 'アカウント名が出ている');
    assertNoLeak(body, [a, b]);
  }
  // 保存した名前の代わりの印も、DB の行以外には出ない(行は blocker・blocked・時刻と印だけ)
  assert.equal(rows().filter((r) => r.blocker_user_id === a.user.id).length, 1);
});

test('名前: 公開のレースで作った(名前を出さない)ブロックも、名前を出してよい対象(コメント・組織の動画・組織限定のレース)から作り直せば、一覧に名前が出る。逆に公開のレースを足しても、その応答は名前を出さない', { skip }, async () => {
  const { a, b, org } = await scene();
  const pub = mkRace({ visibility: 'public', created_by_user_id: b.user.id });
  const fin = await h.recordFull(b, { visibility: 'org' }, orgH(org));
  const cm = await dayComment(b, org, fin.fin.attachedTo.id);
  const first = await json(await block(a, 'race', pub), 201);
  assert.equal(first.block.displayName, RACE_LABEL);
  // 名前を出してよい対象(コメント)から。同じ id の 200 で、名前が出て、一覧もそうなる
  const viaComment = await json(await block(a, 'comment', cm, orgH(org)), 200);
  assert.equal(viaComment.block.id, first.block.id);
  assert.equal(viaComment.block.displayName, b.user.name);
  assert.deepEqual((await json(await api('GET', '/api/blocks', a), 200)).blocks.map((x) => x.displayName), [b.user.name]);
  // もう一度、公開のレースから。この応答は名前を出さない(その人が公開レースの作成者だと名前で教えない)
  const again = await json(await block(a, 'race', pub), 200);
  assert.equal(again.block.id, first.block.id);
  assert.equal(again.block.displayName, RACE_LABEL);
  assert.ok(!JSON.stringify(again).includes(b.user.name));
  assert.equal(rows().filter((r) => r.blocker_user_id === a.user.id).length, 1);
});

test('名前: 組織の部員でなく、公開のレースに共有された動画としてしか読めない動画のブロックも、投稿者の名前を出さない。組織の部員が読める動画は名前を出す', { skip }, async () => {
  const { a, b, c, org } = await scene();
  const video = mkVideo(org, b.user.id);
  const pub = mkRace({ visibility: 'public', created_by_user_id: a.user.id });
  h.races.shareVideo({ raceId: pub, videoId: video.id, userId: b.user.id, now: 1 });
  const viaRace = await json(await block(c, 'video', video.id), 201); // c は組織の外。レースの共有でだけ読める
  assert.equal(viaRace.block.displayName, VIDEO_LABEL);
  assert.ok(!JSON.stringify(viaRace).includes(b.user.name));
  assert.deepEqual((await json(await api('GET', '/api/blocks', c), 200)).blocks.map((x) => x.displayName), [VIDEO_LABEL]);
  const viaOrg = await json(await block(a, 'video', video.id, orgH(org)), 201); // a は部員。組織の動画として読める
  assert.equal(viaOrg.block.displayName, b.user.name);
});

test('作成者の割り出し: レース = 作った人、動画 = アップロードした人、コメント = 書いた人(旧動画コメントの id も comment で受ける)', { skip }, async () => {
  const { a, b, org } = await scene();
  const x = h.mkUser(); const y = h.mkUser(); const z = h.mkUser();
  h.accounts.linkMember({ orgId: org.id, userId: x.user.id, rosterId: null, now: clock });
  h.accounts.linkMember({ orgId: org.id, userId: y.user.id, rosterId: null, now: clock });
  h.accounts.linkMember({ orgId: org.id, userId: z.user.id, rosterId: null, now: clock });
  const fin = await h.recordFull(b, { visibility: 'org' }, orgH(org));
  const dayId = fin.fin.attachedTo.id;
  // レース: x が作った(組織限定。名前を出してよい)
  const race = mkRace({ visibility: 'org', org_id: org.id, created_by_user_id: x.user.id });
  assert.equal((await json(await block(a, 'race', race), 201)).block.displayName, x.user.name);
  // 動画: y がアップロードした(組織の部員 a が読める)
  const video = mkVideo(org, y.user.id);
  assert.equal((await json(await block(a, 'video', video.id, orgH(org)), 201)).block.displayName, y.user.name);
  // コメント: z が書いた(練習日のコメントは組織の部員が読める)
  const cm = await dayComment(z, org, dayId);
  assert.equal((await json(await block(a, 'comment', cm, orgH(org)), 201)).block.displayName, z.user.name);
  // 旧動画コメント: b が書いた(練習の組織の部員が読める)
  h.db.prepare("INSERT INTO practice_days (id, org_id, date, rev, created_at, updated_at) VALUES ('pd_01d0000001', ?, '2026-10-26', 0, 1, 1)").run(org.id);
  h.db.prepare("INSERT INTO reflections (id, practice_day_id, position, author_user_id, visibility, body, created_at, updated_at) VALUES ('r_old', 'pd_01d0000001', 1, ?, 'org', '{\"id\":\"refl_old\"}', 1, 1)").run(b.user.id);
  const old = h.videoComments.insert({ orgId: org.id, scope: 'practice', practiceDayId: 'pd_01d0000001', videoKey: '["a.mov",1]', videoName: 'a.mov', positionMs: 1, text: '旧', authorUserId: b.user.id, now: clock });
  assert.match(old.id, /^vc_/);
  assert.equal((await json(await block(a, 'comment', old.id, orgH(org)), 201)).block.displayName, b.user.name);
  assert.deepEqual(rows().filter((r) => r.blocker_user_id === a.user.id).map((r) => r.blocked_user_id).sort(), [x, y, z, b].map((u) => u.user.id).sort());
});

test('作れない: 読めない対象・無い対象は 404 で同じ応答(通報と同じ読める規則)。何も保存しない', { skip }, async () => {
  const { a, b, c, org } = await scene();
  const orgRace = mkRace({ visibility: 'org', org_id: org.id, created_by_user_id: b.user.id });
  const video = mkVideo(org, b.user.id);
  const uploading = mkVideo(org, b.user.id, { status: 'uploading' });
  const priv = await h.recordFull(b, { visibility: 'private' }, orgH(org));
  const onPriv = await dayComment(b, org, priv.fin.attachedTo.id);
  const before = n();
  // 組織の外の c は、組織限定のレース・組織の動画・組織の練習日のコメントを読めない
  const hidden = [
    await block(c, 'race', orgRace), await block(c, 'video', video.id), await block(c, 'comment', onPriv),
  ];
  const missing = [
    await block(c, 'race', 'race_nothing'), await block(c, 'video', 'vid_nothing'), await block(c, 'comment', 'cm_nothing'),
  ];
  for (const r of [...hidden, ...missing]) assert.equal(r.status, 404);
  const bodies = await Promise.all([...hidden, ...missing].map((r) => r.json()));
  assert.equal(bodies[0].error.code, 'not_found');
  for (const b2 of bodies) assert.deepEqual(b2, bodies[0]);
  // 作りかけの動画は部員でも読めない
  assert.equal((await block(a, 'video', uploading.id, orgH(org))).status, 404);
  assert.equal(n(), before);
  // 読める人は作れる(同じ対象)
  assert.equal((await block(a, 'race', orgRace, orgH(org))).status, 201);
});

test('作れない: 作成者が無い(作った人を外したレース)・退会済み(アカウントが消えた動画の投稿者)は 404', { skip }, async () => {
  const { a, b, org } = await scene();
  const noAuthor = mkRace({ created_by_user_id: null });
  const gone = h.mkUser();
  h.accounts.linkMember({ orgId: org.id, userId: gone.user.id, rosterId: null, now: clock });
  const goneRace = mkRace({ created_by_user_id: gone.user.id });
  const goneVideo = mkVideo(org, gone.user.id);
  const detached = mkVideo(org, `deleted-${b.user.id}`); // 退会のときに videosRepo.releaseUploader が入れる形
  const goneComment = await dayComment(gone, org, (await h.recordFull(b, { visibility: 'org' }, orgH(org))).fin.attachedTo.id);
  h.accounts.markUserDeleted(gone.user.id, 5);
  const before = n();
  assert.equal((await block(a, 'race', noAuthor)).status, 404);
  assert.equal((await block(a, 'race', goneRace)).status, 404);
  assert.equal((await block(a, 'video', goneVideo.id, orgH(org))).status, 404);
  assert.equal((await block(a, 'video', detached.id, orgH(org))).status, 404);
  assert.equal((await block(a, 'comment', goneComment, orgH(org))).status, 404);
  assert.equal(n(), before);
});

test('作れない: 作成者が自分なら 422 invalid_input(レース・動画・コメント・旧動画コメント)', { skip }, async () => {
  const { a, b, org } = await scene();
  const race = mkRace({ created_by_user_id: a.user.id });
  const video = mkVideo(org, a.user.id);
  const fin = await h.recordFull(b, { visibility: 'org' }, orgH(org));
  const mine = await dayComment(a, org, fin.fin.attachedTo.id);
  h.db.prepare("INSERT INTO practice_days (id, org_id, date, rev, created_at, updated_at) VALUES ('pd_5e1f000001', ?, '2026-10-26', 0, 1, 1)").run(org.id);
  h.db.prepare("INSERT INTO reflections (id, practice_day_id, position, author_user_id, visibility, body, created_at, updated_at) VALUES ('r_self', 'pd_5e1f000001', 1, ?, 'org', '{\"id\":\"refl_self\"}', 1, 1)").run(b.user.id);
  const old = h.videoComments.insert({ orgId: org.id, scope: 'practice', practiceDayId: 'pd_5e1f000001', videoKey: '["a.mov",1]', videoName: 'a.mov', positionMs: 1, text: '旧', authorUserId: a.user.id, now: clock });
  const before = n();
  for (const [t, id] of [['race', race], ['video', video.id], ['comment', mine], ['comment', old.id]]) {
    const r = await block(a, t, id, orgH(org));
    assert.equal(r.status, 422, `${t} ${id}`);
    assert.equal((await r.json()).error.code, 'invalid_input');
  }
  assert.equal(n(), before);
});

test('入力: targetType は race・video・comment、targetId は 1〜200 字の文字列。不正は 422。未ログイン・共有ログインは 401', { skip }, async () => {
  const { a, b } = await scene();
  const race = mkRace({ created_by_user_id: b.user.id });
  const before = n();
  const bads = [{}, { targetType: 'race' }, { targetId: race }, { targetType: 'day', targetId: race }, { targetType: 'user', targetId: b.user.id },
    { targetType: 'race', targetId: '' }, { targetType: 'race', targetId: 5 }, { targetType: 'race', targetId: 'x'.repeat(201) }, { targetType: ['race'], targetId: race }, [], 'x'];
  for (const body of bads) {
    const r = await api('POST', '/api/blocks', a, body);
    assert.equal(r.status, 422, JSON.stringify(body));
    assert.equal((await r.json()).error.code, 'invalid_input');
  }
  assert.equal((await h.call('POST', '/api/blocks', a.tok, '{oops', { 'content-type': 'application/json' })).status, 422);
  assert.equal((await api('POST', '/api/blocks', null, { targetType: 'race', targetId: race })).status, 401);
  assert.equal((await h.call('POST', '/api/blocks', 'shared-secret', { targetType: 'race', targetId: race })).status, 401);
  assert.equal((await api('GET', '/api/blocks', null)).status, 401);
  assert.equal((await api('DELETE', '/api/blocks/bl_x', null)).status, 401);
  assert.equal(n(), before);
});

test('所属していない組織のヘッダは 403 org_forbidden', { skip }, async () => {
  const { a, c } = await scene();
  const race = mkRace({ created_by_user_id: c.user.id });
  const r = await block(a, 'race', race, { 'x-sailviz-org': 'org_not_mine' });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error.code, 'org_forbidden');
  assert.equal((await api('GET', '/api/blocks', a, undefined, { 'x-sailviz-org': 'org_not_mine' })).status, 403);
});

test('本文を待つ間に退会したら 401 で保存しない', { skip }, async () => {
  const { a, b } = await scene();
  const race = mkRace({ created_by_user_id: b.user.id });
  const { request } = await import('node:http');
  const url = new URL(`${h.base}/api/blocks`);
  const text = JSON.stringify({ targetType: 'race', targetId: race });
  const cut = Math.floor(text.length / 2);
  const before = n();
  const status = await new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: { authorization: `Bearer ${a.tok}`, 'content-type': 'application/json' } }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.write(text.slice(0, cut));
    setTimeout(() => { h.accounts.markUserDeleted(a.user.id, 5); req.end(text.slice(cut)); }, 50);
  });
  assert.equal(status, 401);
  assert.equal(n(), before);
});

test('GET /api/blocks: 自分のブロックだけ、新しい順。{ blocks: [{ id, displayName, createdAt }] } で、userId・メールを出さない', { skip }, async () => {
  const a = h.mkUser(); const x = h.mkUser(); const y = h.mkUser(); const z = h.mkUser(); const other = h.mkUser();
  const org = h.mkOrg(a, x, y, z, other);
  assert.deepEqual(await json(await api('GET', '/api/blocks', a), 200), { blocks: [] });
  const orgRace = (u) => mkRace({ visibility: 'org', org_id: org.id, created_by_user_id: u.user.id }); // 組織限定のレース(作った人の名前を出してよい)
  const rx = orgRace(x); const ry = orgRace(y); const rz = orgRace(z);
  state.now = clock + 10; const bx = (await json(await block(a, 'race', rx), 201)).block;
  state.now = clock + 20; const by = (await json(await block(a, 'race', ry), 201)).block;
  state.now = clock + 20; const bz = (await json(await block(a, 'race', rz), 201)).block; // 同じ時刻は後のほうが先
  state.now = clock + 30; await json(await block(other, 'race', rx), 201); // ほかの人のブロックは出ない
  const list = await json(await api('GET', '/api/blocks', a), 200);
  assert.deepEqual(list, { blocks: [bz, by, bx] });
  assert.deepEqual(list.blocks.map((b) => b.displayName), [z.user.name, y.user.name, x.user.name]);
  for (const b of list.blocks) assert.deepEqual(Object.keys(b).sort(), ['createdAt', 'displayName', 'id']);
  assertNoLeak(list, [a, x, y, z, other]);
  assert.equal(list.blocks.length, 3);
  assert.deepEqual((await json(await api('GET', '/api/blocks', other), 200)).blocks.map((b) => b.displayName), [x.user.name]);
  state.now = clock;
});

test('DELETE /api/blocks/:id: 自分のブロックは 204 で消え、もう一度は 404。ほかの人のブロック・無い id は 404 で何も消さない', { skip }, async () => {
  const a = h.mkUser(); const other = h.mkUser(); const x = h.mkUser();
  const rx = mkRace({ created_by_user_id: x.user.id });
  const mine = (await json(await block(a, 'race', rx), 201)).block;
  const theirs = (await json(await block(other, 'race', rx), 201)).block;
  const before = n();
  assert.equal((await api('DELETE', `/api/blocks/${theirs.id}`, a)).status, 404);
  assert.equal((await api('DELETE', '/api/blocks/bl_nothing', a)).status, 404);
  assert.equal((await api('DELETE', '/api/blocks/%E0%A4%A', a)).status, 404); // 壊れた % エスケープ
  assert.equal(n(), before);
  const r = await api('DELETE', `/api/blocks/${mine.id}`, a);
  assert.equal(r.status, 204);
  assert.equal(await r.text(), '');
  assert.deepEqual(await json(await api('GET', '/api/blocks', a), 200), { blocks: [] });
  assert.equal((await api('DELETE', `/api/blocks/${mine.id}`, a)).status, 404);
  assert.equal((await json(await api('GET', '/api/blocks', other), 200)).blocks.length, 1);
  // 解除したあとにもう一度ブロックすると、新しい id で 201
  const again = (await json(await block(a, 'race', rx), 201)).block;
  assert.notEqual(again.id, mine.id);
});

test('blocks が無いサーバ(古い組み立て)では /api/blocks は 503', { skip }, async () => {
  const t = await startApi({ blocks: null });
  try {
    const u = t.mkUser();
    for (const [m, p, body] of [['GET', '/api/blocks'], ['POST', '/api/blocks', { targetType: 'race', targetId: 'x' }], ['DELETE', '/api/blocks/bl_x']]) {
      const r = await t.call(m, p, u.tok, body);
      assert.equal(r.status, 503, `${m} ${p}`);
      assert.equal((await r.json()).error.code, 'unavailable');
    }
  } finally { await t.close(); }
});

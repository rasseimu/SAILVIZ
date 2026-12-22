// test/blocks-hide.test.js — ブロックで隠れる範囲(コメント・動画・レース)。実際の HTTP 呼び出しで、一覧・詳細・再生・共有された練習・旧 API を見る。合成データのみ。
//  - ブロックした人(me)の応答からだけ、ブロックされた人(bad)のコメント・動画・レースが消える
//  - ブロックしていない人・ブロックされた人・組織の外の人の応答は、同じデータで、ブロックの前後で JSON が 1 バイトも変わらない
//  - 隠さないもの: 他人のレースの参加者の艇・結果、組織の練習日の記録・航跡、件数の表示
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, T0 } from './helpers/apiHarness.js';

const DATE = '2026-10-26';
const R2 = { accountId: 'acc', bucket: 'bkt', accessKeyId: 'AK', secretAccessKey: 'SK' };
const orgH = (org) => ({ 'x-sailviz-org': org.id });
const SHARED_ORG = 'o_blocksshared';

// 組織 org(admin が管理者、me・bad・ok が部員)と、組織の外の g。bad の持ち物と、ほかの人の持ち物を同じように作る。
async function scene() {
  let t;
  try { return await build((x) => { t = x; }); } catch (e) { if (t) await t.close(); throw e; } // 組み立てに失敗しても、サーバを閉じる(閉じないとテストが終わらない)
}
async function build(onServer) {
  const t = await startApi({ migrationOrgId: SHARED_ORG, r2: { ...R2, fetch: async () => new Response('', { status: 500 }) } });
  onServer(t);
  const admin = t.mkUser(); const me = t.mkUser(); const bad = t.mkUser(); const ok = t.mkUser(); const g = t.mkUser();
  const org = t.mkOrg(admin, me, bad, ok);
  const H = orgH(org);
  const api = (method, p, u, body, headers = H) => t.call(method, p, u?.tok, body, headers);
  const json = async (r, status) => { assert.equal(r.status, status, `status ${r.status} ${await r.clone().text()}`); return r.json(); };

  // 練習日(admin・bad・ok の組織向けの記録)
  const recs = {
    admin: await t.recordFull(admin, { visibility: 'org', boatNo: '1111' }, H, T0),
    bad: await t.recordFull(bad, { visibility: 'org', boatNo: '2222' }, H, T0 + 600_000),
    ok: await t.recordFull(ok, { visibility: 'org', boatNo: '3333' }, H, T0 + 1_200_000),
  };
  const pd = recs.admin.fin.attachedTo.id;

  // 動画(組織の動画): bad・ok・me が上げた
  let vseq = 0;
  const mkVideo = (u) => {
    vseq += 1;
    return t.videos.create({
      id: `hv_${vseq}`, orgId: org.id, practiceDate: DATE, uploaderUserId: u.user.id, originalName: `h${vseq}.mov`,
      recordedAt: T0 + vseq * 1000, durationS: 60, sizeBytes: 100, storage: 'r2', r2Key: `videos/${org.id}/h${vseq}.mp4`, status: 'ready', createdAt: 0,
    }).id;
  };
  const v = { bad: mkVideo(bad), ok: mkVideo(ok), me: mkVideo(me) };

  // コメント(新): 練習日・記録・動画へ。動画 v.bad には、bad 自身と、ほかの人(ok)のコメントがつく。
  const cm = async (u, targetType, targetId, text, extra = {}) => (await json(await api('POST', '/api/comments', u, { targetType, targetId, text, ...extra }), 201)).id;
  const c = {
    dayBad: await cm(bad, 'day', pd, 'bad:練習日'), dayOk: await cm(ok, 'day', pd, 'ok:練習日'), dayMe: await cm(me, 'day', pd, 'me:練習日'),
    sesBad: await cm(bad, 'session', recs.admin.s.id, 'bad:記録'), sesOk: await cm(ok, 'session', recs.admin.s.id, 'ok:記録'),
    vidOkByBad: await cm(bad, 'video', v.ok, 'bad:ok の動画へ', { positionMs: 1000 }), vidOkByOk: await cm(ok, 'video', v.ok, 'ok:ok の動画へ', { positionMs: 2000 }),
    vidBadByBad: await cm(bad, 'video', v.bad, 'bad:bad の動画へ', { positionMs: 3000 }), vidBadByOk: await cm(ok, 'video', v.bad, 'ok:bad の動画へ', { positionMs: 4000 }),
  };

  // 旧動画コメント(練習・勉強動画)
  const oldDay = 'pd_b10c01d001'; // 旧 API の練習 ID は pd_ + 16 進 10 桁
  t.db.prepare("INSERT INTO practice_days (id, org_id, date, rev, created_at, updated_at) VALUES (?, ?, ?, 0, 1, 1)").run(oldDay, org.id, DATE);
  t.db.prepare("INSERT INTO reflections (id, practice_day_id, position, author_user_id, visibility, body, created_at, updated_at) VALUES ('r_blk', ?, 1, ?, 'org', '{\"id\":\"refl_blk\"}', 1, 1)").run(oldDay, admin.user.id);
  const old = {};
  for (const [name, u] of [['bad', bad], ['ok', ok], ['me', me]]) {
    old[name] = (await json(await api('POST', `/api/projects/${oldDay}/video-comments`, u, { videoName: 'IMG_0001.MOV', videoT: 1791015000000, positionMs: 1000, text: `${name}:旧` }), 201)).id;
  }
  const study = {};
  for (const [name, u] of [['bad', bad], ['ok', ok], ['me', me]]) {
    study[name] = (await json(await api('POST', '/api/study-comments', u, { videoName: 'clip.mp4', videoSize: 1234, positionMs: 500, text: `${name}:勉強` }), 201)).id;
  }

  // レース: bad が作った(全体公開・組織限定)、ok が作った、me が作った。bad・ok・me が rOk に参加、me は rBad にも参加。
  let rseq = 0;
  const mkRace = (over) => {
    rseq += 1;
    const r = { id: `hr_${rseq}`, name: `レース${rseq}`, starts_at: 1, visibility: 'public', org_id: null, created_at: 1, updated_at: 1, ...over };
    const ks = Object.keys(r);
    t.db.prepare(`INSERT INTO races (${ks.join(', ')}) VALUES (${ks.map(() => '?').join(', ')})`).run(...ks.map((k) => r[k]));
    return r.id;
  };
  const r = {
    bad: mkRace({ created_by_user_id: bad.user.id }), orgBad: mkRace({ visibility: 'org', org_id: org.id, created_by_user_id: bad.user.id }),
    ok: mkRace({ created_by_user_id: ok.user.id }), me: mkRace({ created_by_user_id: me.user.id }),
  };
  for (const [race, u, boat] of [[r.ok, bad, '777'], [r.ok, ok, '888'], [r.ok, me, '999'], [r.bad, me, '555']]) {
    t.races.upsertEntry({ raceId: race, userId: u.user.id, boatNo: boat, displayName: null, now: 1 });
  }
  // レースに共有した動画: (動画の投稿者, 共有した人) = (ok, ok) は見える、(bad, ok) と (me, bad) は隠れる
  t.races.shareVideo({ raceId: r.ok, videoId: v.ok, userId: ok.user.id, now: 10 });
  t.races.shareVideo({ raceId: r.ok, videoId: v.bad, userId: ok.user.id, now: 20 });
  t.races.shareVideo({ raceId: r.ok, videoId: v.me, userId: bad.user.id, now: 30 });
  t.races.shareVideo({ raceId: r.me, videoId: v.bad, userId: me.user.id, now: 40 }); // 共有した人が me なので、投稿者 bad で隠れる

  // 共有された練習: admin が team のリンクを作り、me・ok・bad・admin が開く
  const share = await json(await api('POST', '/api/shares', admin, { practiceDayId: pd, permission: 'comment' }), 201);
  const shareId = {};
  for (const [name, u] of [['me', me], ['ok', ok], ['bad', bad], ['admin', admin]]) {
    shareId[name] = (await json(await api('POST', '/api/shares/open', u, { token: share.token }), 200)).shareId;
  }
  assert.equal(new Set(Object.values(shareId)).size, 1);
  const sid = shareId.me;

  const users = { me, ok, bad, admin, g };
  const urls = [
    `/api/comments?dayId=${pd}`, `/api/projects/${oldDay}/video-comments`, '/api/study-comments',
    `/api/orgs/${org.id}/practice/${DATE}/videos`, `/api/orgs/${org.id}/practice/${DATE}/sessions`, `/api/orgs/${org.id}/practice/${DATE}/ranking`,
    '/api/practice-days?scope=org', `/api/practice-days/${pd}`,
    '/api/races', '/api/races?status=joined', '/api/races?status=live', '/api/races?q=%E3%83%AC%E3%83%BC%E3%82%B9',
    ...Object.values(r).flatMap((id) => [`/api/races/${id}`, `/api/races/${id}/results`, `/api/races/${id}/tracks`, `/api/races/${id}/videos`]),
    ...Object.values(v).flatMap((id) => [`/api/videos/${id}/stream`, `/api/races/${r.ok}/videos/${id}/stream`, `/api/races/${r.me}/videos/${id}/stream`, `/api/shared-practice/${sid}/videos/${id}/stream`]),
    '/api/shared-practice', `/api/shared-practice/${sid}`, `/api/shared-practice/${sid}/sessions/${recs.bad.s.id}/track`,
  ];
  // 全ユーザー × 全 URL の応答({ status, body })
  const reads = async (u) => {
    const out = {};
    for (const url of urls) {
      const res = await t.call('GET', url, u.tok, undefined, u === g ? {} : H);
      out[url] = { status: res.status, body: await res.json() };
    }
    return out;
  };
  const readAll = async () => Object.fromEntries(await Promise.all(Object.entries(users).map(async ([k, u]) => [k, await reads(u)])));
  return { t, api, json, users, org, pd, oldDay, recs, v, c, old, study, r, sid, urls, reads, readAll, shareId };
}

const ids = (rows) => rows.map((x) => x.id);

test('ブロックした人(me)の応答から、bad のコメント・動画・レースが、一覧・詳細・再生・共有された練習・旧 API で消える', { skip }, async () => {
  const s = await scene();
  try {
    const { t, users, c, old, study, v, r, sid, pd } = s;
    const before = await s.readAll();
    const bad = users.bad;
    // me が bad をブロックする(bad の全体公開のレースを見て)
    const made = await s.json(await s.api('POST', '/api/blocks', users.me, { targetType: 'race', targetId: r.bad }), 201);
    assert.equal(made.block.displayName, 'レースの作成者'); // 全体公開のレースから作ったので、アカウント名は出さない
    assert.ok(!JSON.stringify(made).includes(bad.user.name));
    const after = await s.readAll();
    const B = before.me; const A = after.me;
    const same = (url) => assert.deepEqual(A[url], B[url], `変わらないはずの応答が変わった: ${url}`);
    const gone = (url) => { assert.equal(A[url].status, 404, url); assert.equal(A[url].body.error.code, 'not_found', url); };

    // コメント(新): bad が書いたコメントと、bad の動画へのコメントが消える。ほかは同じ順・同じ内容
    const cUrl = `/api/comments?dayId=${pd}`;
    assert.equal(B[cUrl].body.comments.length, 9);
    const keep = (x) => x.author.userId !== bad.user.id && x.targetId !== v.bad;
    assert.deepEqual(A[cUrl].body.comments, B[cUrl].body.comments.filter(keep));
    assert.deepEqual(ids(A[cUrl].body.comments).sort(), [c.dayOk, c.dayMe, c.sesOk, c.vidOkByOk].sort());
    // 旧動画コメント(練習)・勉強動画のコメント
    const oUrl = `/api/projects/${s.oldDay}/video-comments`;
    assert.equal(B[oUrl].body.comments.length, 3);
    assert.deepEqual(A[oUrl].body, { ...B[oUrl].body, comments: B[oUrl].body.comments.filter((x) => x.authorUserId !== bad.user.id) });
    assert.deepEqual(ids(A[oUrl].body.comments).sort(), [old.ok, old.me].sort());
    const sUrl = '/api/study-comments';
    assert.equal(B[sUrl].body.comments.length, 3);
    assert.deepEqual(A[sUrl].body, { ...B[sUrl].body, comments: B[sUrl].body.comments.filter((x) => x.authorUserId !== bad.user.id) });
    assert.deepEqual(ids(A[sUrl].body.comments).sort(), [study.ok, study.me].sort());

    // 動画: 練習日の動画の一覧から消え、再生は 404。ほかの人の動画は同じ
    const vUrl = `/api/orgs/${s.org.id}/practice/${DATE}/videos`;
    assert.deepEqual(ids(B[vUrl].body).sort(), [v.bad, v.ok, v.me].sort());
    assert.deepEqual(A[vUrl].body, B[vUrl].body.filter((x) => x.id !== v.bad));
    gone(`/api/videos/${v.bad}/stream`);
    same(`/api/videos/${v.ok}/stream`); same(`/api/videos/${v.me}/stream`);
    assert.equal(A[`/api/videos/${v.ok}/stream`].status, 200);

    // レース: 一覧から消え(全部の絞り込みで)、詳細と配下は 404。ほかのレースは同じ
    const listUrls = ['/api/races', '/api/races?status=joined', '/api/races?status=live', '/api/races?q=%E3%83%AC%E3%83%BC%E3%82%B9'];
    for (const u of listUrls) {
      assert.deepEqual(A[u].body.races, B[u].body.races.filter((x) => x.id !== r.bad && x.id !== r.orgBad), u);
    }
    assert.deepEqual(ids(B['/api/races'].body.races).sort(), Object.values(r).sort());
    assert.deepEqual(ids(A['/api/races'].body.races).sort(), [r.ok, r.me].sort());
    assert.deepEqual(ids(B['/api/races?status=joined'].body.races).sort(), [r.ok, r.bad].sort());
    assert.deepEqual(ids(A['/api/races?status=joined'].body.races), [r.ok]);
    for (const id of [r.bad, r.orgBad]) for (const sub of ['', '/results', '/tracks', '/videos']) gone(`/api/races/${id}${sub}`);
    for (const id of [r.ok, r.me]) for (const sub of ['', '/results', '/tracks']) same(`/api/races/${id}${sub}`);

    // レースの動画: 投稿者か共有した人が bad のものが、一覧・再生から消える
    const rvUrl = `/api/races/${r.ok}/videos`;
    assert.deepEqual(ids(B[rvUrl].body.videos).sort(), [v.bad, v.ok, v.me].sort());
    assert.deepEqual(A[rvUrl].body.videos, B[rvUrl].body.videos.filter((x) => x.id === v.ok));
    gone(`/api/races/${r.ok}/videos/${v.bad}/stream`);
    gone(`/api/races/${r.ok}/videos/${v.me}/stream`); // me の動画でも、bad が共有したものは隠れる
    same(`/api/races/${r.ok}/videos/${v.ok}/stream`);
    assert.equal(A[`/api/races/${r.ok}/videos/${v.ok}/stream`].status, 200);
    assert.deepEqual(ids(B[`/api/races/${r.me}/videos`].body.videos), [v.bad]);
    assert.deepEqual(A[`/api/races/${r.me}/videos`].body.videos, []);
    gone(`/api/races/${r.me}/videos/${v.bad}/stream`);

    // 共有された練習: 動画・コメントから消え、再生は 404。記録・航跡は同じ
    const shUrl = `/api/shared-practice/${sid}`;
    assert.deepEqual(ids(B[shUrl].body.videos).sort(), [v.bad, v.ok, v.me].sort());
    assert.deepEqual(A[shUrl].body, {
      ...B[shUrl].body,
      videos: B[shUrl].body.videos.filter((x) => x.id !== v.bad),
      comments: B[shUrl].body.comments.filter((x) => !String(x.text).startsWith('bad:') && x.targetId !== v.bad),
    });
    assert.deepEqual(B[shUrl].body.comments.map((x) => x.text).sort(), [
      'bad:bad の動画へ', 'bad:ok の動画へ', 'bad:記録', 'bad:練習日', 'me:練習日', 'ok:bad の動画へ', 'ok:ok の動画へ', 'ok:記録', 'ok:練習日'].sort());
    assert.deepEqual(A[shUrl].body.comments.map((x) => x.text).sort(), ['me:練習日', 'ok:ok の動画へ', 'ok:記録', 'ok:練習日'].sort());
    gone(`/api/shared-practice/${sid}/videos/${v.bad}/stream`);
    same(`/api/shared-practice/${sid}/videos/${v.ok}/stream`);
    assert.equal(A[`/api/shared-practice/${sid}/videos/${v.ok}/stream`].status, 200);
    same(`/api/shared-practice/${sid}/sessions/${s.recs.bad.s.id}/track`);
    assert.equal(A[`/api/shared-practice/${sid}/sessions/${s.recs.bad.s.id}/track`].status, 200);
    same('/api/shared-practice');

    // 隠さないもの: 他人のレースの参加者の艇・結果、組織の練習日の記録・航跡・件数、練習日の中身
    assert.ok(B[`/api/races/${r.ok}`].body.entries.some((e) => e.boatNo === '777'), 'bad の艇は参加者に残る');
    same(`/api/races/${r.ok}`); same(`/api/races/${r.ok}/results`);
    same(`/api/orgs/${s.org.id}/practice/${DATE}/sessions`); same(`/api/orgs/${s.org.id}/practice/${DATE}/ranking`);
    assert.ok(B[`/api/orgs/${s.org.id}/practice/${DATE}/sessions`].body.some((x) => x.boatNo === '2222'));
    same('/api/practice-days?scope=org'); same(`/api/practice-days/${pd}`);
    const days = B['/api/practice-days?scope=org'].body;
    assert.ok(days.some((d) => d.videoCount === 3 && d.commentCount >= 9), `件数は隠した分も数えたまま: ${JSON.stringify(days)}`);

    // ブロックしていない人・ブロックされた人・管理者・組織の外の人の応答は、ブロックの前後で 1 バイトも変わらない
    for (const name of ['ok', 'bad', 'admin', 'g']) assert.deepEqual(after[name], before[name], `${name} の応答が変わった`);
    assert.equal(JSON.stringify(after.ok), JSON.stringify(before.ok));
    // bad から見ると、me のものは今までどおり見える(向きがある)
    assert.ok(ids(after.bad['/api/races'].body.races).includes(r.me));
    assert.ok(ids(after.bad[cUrl].body.comments).includes(c.dayMe));

    // me の応答のうち、上で触れていない URL は変わっていない(隠す対象以外は何も動かない)
    const touched = new Set([cUrl, oUrl, sUrl, vUrl, ...listUrls, shUrl, rvUrl, `/api/races/${r.me}/videos`,
      ...[r.bad, r.orgBad].flatMap((id) => ['', '/results', '/tracks', '/videos'].map((x) => `/api/races/${id}${x}`)),
      `/api/videos/${v.bad}/stream`, `/api/races/${r.ok}/videos/${v.bad}/stream`, `/api/races/${r.ok}/videos/${v.me}/stream`, `/api/races/${r.me}/videos/${v.bad}/stream`,
      `/api/shared-practice/${sid}/videos/${v.bad}/stream`]);
    for (const url of s.urls) if (!touched.has(url)) assert.deepEqual(A[url], B[url], url);
    void t;
  } finally { await s.t.close(); }
});

test('ブロックを解除すると、me の応答はすべてブロック前に戻る', { skip }, async () => {
  const s = await scene();
  try {
    const before = await s.reads(s.users.me);
    const made = await s.json(await s.api('POST', '/api/blocks', s.users.me, { targetType: 'comment', targetId: s.c.dayBad }), 201); // コメントから作っても同じ
    const during = await s.reads(s.users.me);
    assert.notDeepEqual(during, before);
    assert.equal((await s.api('DELETE', `/api/blocks/${made.block.id}`, s.users.me)).status, 204);
    assert.deepEqual(await s.reads(s.users.me), before);
  } finally { await s.t.close(); }
});

test('作り方によらず同じ人が隠れる(動画・旧動画コメントから作る)。ほかの人のブロックは自分に効かない', { skip }, async () => {
  const s = await scene();
  try {
    const { users, v, old, r } = s;
    const base = await s.reads(users.ok);
    // ok が、bad の動画から bad をブロックする
    await s.json(await s.api('POST', '/api/blocks', users.ok, { targetType: 'video', targetId: v.bad }), 201);
    const okAfter = await s.reads(users.ok);
    assert.equal(okAfter[`/api/races/${r.bad}`].status, 404);
    assert.equal(okAfter[`/api/videos/${v.bad}/stream`].status, 404);
    // me は何もしていない。ok のブロックは me に効かない
    const me0 = await s.reads(users.me);
    assert.equal(me0[`/api/races/${r.bad}`].status, 200);
    assert.equal(me0[`/api/videos/${v.bad}/stream`].status, 200);
    // me が、bad の旧動画コメントから bad をブロックしても同じ
    await s.json(await s.api('POST', '/api/blocks', users.me, { targetType: 'comment', targetId: old.bad }), 201);
    const me1 = await s.reads(users.me);
    assert.equal(me1[`/api/races/${r.bad}`].status, 404);
    assert.deepEqual(ids(me1[`/api/comments?dayId=${s.pd}`].body.comments).sort(), [s.c.dayOk, s.c.dayMe, s.c.sesOk, s.c.vidOkByOk].sort());
    assert.deepEqual(ids(me1[`/api/projects/${s.oldDay}/video-comments`].body.comments).sort(), [old.ok, old.me].sort());
    assert.notDeepEqual(okAfter, base);
  } finally { await s.t.close(); }
});

test('ブロックしても、本人・管理者がコメントを書く・消す操作や、動画・レースの管理操作は今までどおり(隠すのは読む側だけ)', { skip }, async () => {
  const s = await scene();
  try {
    const { users, c, r } = s;
    await s.json(await s.api('POST', '/api/blocks', users.me, { targetType: 'race', targetId: r.bad }), 201);
    // me は自分のコメントを今までどおり消せる・書ける
    const w = await s.json(await s.api('POST', '/api/comments', users.me, { targetType: 'day', targetId: s.pd, text: 'ブロックしたあとに書く' }), 201);
    assert.equal(w.author.userId, users.me.user.id);
    assert.equal((await s.api('DELETE', `/api/comments/${w.id}`, users.me)).status, 204);
    assert.equal((await s.api('DELETE', `/api/comments/${c.dayMe}`, users.me)).status, 204);
    // 組織の管理者は、ブロックしていなければ bad のレースを今までどおり管理できる
    assert.equal((await s.api('DELETE', `/api/races/${r.orgBad}`, users.admin)).status, 204);
    // ブロックした me からは、bad のレースの管理操作も 404(読めない扱い)
    assert.equal((await s.api('POST', `/api/races/${r.bad}/end`, users.me)).status, 404);
    assert.equal((await s.api('POST', `/api/races/${r.bad}/entries`, users.me, { boatNo: '1' })).status, 404);
    assert.equal((await s.api('GET', `/api/races/${r.bad}`, users.ok)).status, 200);
  } finally { await s.t.close(); }
});

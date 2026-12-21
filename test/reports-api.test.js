// test/reports-api.test.js — 通報 API(POST /api/reports。016): レース・動画・コメントを通報する。合成データのみ。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, clock, T0 } from './helpers/apiHarness.js';
import { createStubMailer } from '../server/mail.js';

let h;
before(async () => { if (!skip) h = await startApi(); });
after(async () => { if (h) await h.close(); });

const orgH = (org) => ({ 'x-sailviz-org': org.id });
const report = (h0, u, body, headers) => h0.call('POST', '/api/reports', u?.tok, body, headers);
const nReports = (h0 = h) => Number(h0.db.prepare('SELECT COUNT(*) AS n FROM reports').get().n);
let rseq = 0;
const mkRace = (h0, over = {}) => {
  rseq += 1;
  const r = { id: `race_${rseq}`, name: 'テスト大会', starts_at: 1, visibility: 'public', org_id: null, created_at: 1, updated_at: 1, ...over };
  const ks = Object.keys(r);
  h0.db.prepare(`INSERT INTO races (${ks.join(', ')}) VALUES (${ks.map(() => '?').join(', ')})`).run(...ks.map((k) => r[k]));
  return r.id;
};
let vseq = 0;
const mkVideo = (h0, org, uploader, over = {}) => {
  vseq += 1;
  return h0.videos.create({
    id: `rvid_${vseq}`, orgId: org.id, practiceDate: '2026-10-26', uploaderUserId: uploader.user.id, originalName: `r${vseq}.mov`,
    recordedAt: 9_000 + vseq, durationS: 60, sizeBytes: 100, storage: 'r2', r2Key: `videos/${org.id}/r${vseq}.mp4`, status: 'ready', createdAt: 0, ...over,
  });
};

test('レース: 全体公開はログインした全員、組織限定はその組織の部員だけ。読めなければ 404', { skip }, async () => {
  const a = h.mkUser(); const b = h.mkUser(); const c = h.mkUser();
  const org = h.mkOrg(a, b);
  const pub = mkRace(h, { visibility: 'public' });
  const orgRace = mkRace(h, { visibility: 'org', org_id: org.id });

  const r = await report(h, c, { targetType: 'race', targetId: pub, reason: '不適切な表示' });
  assert.equal(r.status, 201);
  const body = await r.json();
  assert.deepEqual(Object.keys(body), ['id']);
  const { id } = body;
  assert.match(id, /^rp_[0-9a-f]{24}$/);
  assert.deepEqual({ ...h.db.prepare('SELECT * FROM reports WHERE id = ?').get(id) },
    { id, target_type: 'race', target_id: pub, reporter_user_id: c.user.id, reason: '不適切な表示', created_at: clock });

  assert.equal((await report(h, b, { targetType: 'race', targetId: orgRace, reason: 'x' }, orgH(org))).status, 201);
  const hidden = await report(h, c, { targetType: 'race', targetId: orgRace, reason: 'x' });
  const missing = await report(h, c, { targetType: 'race', targetId: 'race_nothing', reason: 'x' });
  assert.equal(hidden.status, 404);
  assert.equal(missing.status, 404);
  assert.deepEqual(await hidden.json(), await missing.json());
});

test('動画: 組織の部員だけが通報できる。ほかの人・作りかけの動画は 404', { skip }, async () => {
  const a = h.mkUser(); const b = h.mkUser(); const c = h.mkUser();
  const org = h.mkOrg(a, b);
  const v = mkVideo(h, org, a);
  const up = mkVideo(h, org, a, { status: 'uploading' });
  assert.equal((await report(h, b, { targetType: 'video', targetId: v.id, reason: '動画が不適切' }, orgH(org))).status, 201);
  assert.equal((await report(h, c, { targetType: 'video', targetId: v.id, reason: 'x' })).status, 404);
  assert.equal((await report(h, b, { targetType: 'video', targetId: up.id, reason: 'x' }, orgH(org))).status, 404);
  assert.equal((await report(h, b, { targetType: 'video', targetId: 'nothing', reason: 'x' }, orgH(org))).status, 404);
});

test('コメント: そのコメントを読める人だけが通報できる(読めない記録のコメントは 404)', { skip }, async () => {
  const a = h.mkUser(); const b = h.mkUser(); const c = h.mkUser();
  const org = h.mkOrg(a, b);
  const priv = await h.recordFull(a, { visibility: 'private' }, orgH(org));
  const orgS = await h.recordFull(a, { visibility: 'org', boatNo: '4322' }, orgH(org), T0 + 3600_000);
  const mk = async (sid, text) => (await (await h.call('POST', '/api/comments', a.tok, { targetType: 'session', targetId: sid, text }, orgH(org))).json()).id;
  const onPriv = await mk(priv.s.id, 'a'); const onOrg = await mk(orgS.s.id, 'b');
  assert.equal((await report(h, b, { targetType: 'comment', targetId: onOrg, reason: '悪口' }, orgH(org))).status, 201);
  assert.equal((await report(h, a, { targetType: 'comment', targetId: onPriv, reason: '自分のでも' }, orgH(org))).status, 201);
  assert.equal((await report(h, b, { targetType: 'comment', targetId: onPriv, reason: 'x' }, orgH(org))).status, 404);
  assert.equal((await report(h, c, { targetType: 'comment', targetId: onOrg, reason: 'x' })).status, 404);
  assert.equal((await report(h, b, { targetType: 'comment', targetId: 'cm_nothing', reason: 'x' }, orgH(org))).status, 404);
});

test('コメント: 練習日のコメントは、その組織の部員だけが通報できる(公開の記録があって練習日が見えるだけの人は 404)', { skip }, async () => {
  const a = h.mkUser(); const b = h.mkUser(); const c = h.mkUser();
  const org = h.mkOrg(a, b);
  const pub = await h.recordFull(a, { visibility: 'public' }, orgH(org));
  const pdId = pub.fin.attachedTo.id;
  const day = (await (await h.call('POST', '/api/comments', a.tok, { targetType: 'day', targetId: pdId, text: 'チーム内' }, orgH(org))).json()).id;
  const onPub = (await (await h.call('POST', '/api/comments', a.tok, { targetType: 'session', targetId: pub.s.id, text: '公開の記録へ' }, orgH(org))).json()).id;
  const before = nReports();
  assert.equal((await report(h, c, { targetType: 'comment', targetId: day, reason: 'x' })).status, 404);
  assert.equal(nReports(), before);
  assert.equal((await report(h, c, { targetType: 'comment', targetId: onPub, reason: '公開の記録のほうは読める' })).status, 201);
  assert.equal((await report(h, b, { targetType: 'comment', targetId: day, reason: '部員は読める' }, orgH(org))).status, 201);
});

test('入力: 理由は 1〜500 字、対象の種類は race・video・comment。不正は 422 で保存しない。未ログインは 401', { skip }, async () => {
  const c = h.mkUser();
  const pub = mkRace(h);
  const before = nReports();
  const bads = [
    { targetType: 'race', targetId: pub },
    { targetType: 'race', targetId: pub, reason: '' },
    { targetType: 'race', targetId: pub, reason: '   ' },
    { targetType: 'race', targetId: pub, reason: 'a'.repeat(501) },
    { targetType: 'race', targetId: pub, reason: 5 },
    { targetType: 'day', targetId: pub, reason: 'x' },
    { targetType: 'session', targetId: pub, reason: 'x' },
    { targetId: pub, reason: 'x' },
    { targetType: 'race', reason: 'x' },
    [],
  ];
  for (const b of bads) {
    const r = await report(h, c, b);
    assert.equal(r.status, 422, JSON.stringify(b));
    assert.equal((await r.json()).error.code, 'invalid_input');
  }
  assert.equal((await h.call('POST', '/api/reports', c.tok, '{oops', { 'content-type': 'application/json' })).status, 422);
  assert.equal(nReports(), before);
  assert.equal((await report(h, c, { targetType: 'race', targetId: pub, reason: 'a'.repeat(500) })).status, 201);
  assert.equal((await report(h, null, { targetType: 'race', targetId: pub, reason: 'x' })).status, 401);
  assert.equal((await h.call('POST', '/api/reports', 'shared-secret', { targetType: 'race', targetId: pub, reason: 'x' })).status, 401);
  assert.equal(nReports(), before + 1);
});

test('退会した人の通報は、通報した人を外して残る(既存の退会処理のまま)', { skip }, async () => {
  const c = h.mkUser();
  const id = (await (await report(h, c, { targetType: 'race', targetId: mkRace(h), reason: 'x' })).json()).id;
  h.accounts.eraseUserData({ userId: c.user.id, now: clock });
  assert.equal(h.db.prepare('SELECT reporter_user_id AS r FROM reports WHERE id = ?').get(id).r, null);
});

// ---- 運営への通知(REPORT_MAIL_TO) ----

async function withMail(opts, fn) {
  const mailer = opts.mailer ?? createStubMailer();
  const h2 = await startApi({ mailer, ...('reportMailTo' in opts ? { reportMailTo: opts.reportMailTo } : {}) });
  try { await fn(h2, mailer); } finally { await h2.close(); }
}

test('通知: 送り先(REPORT_MAIL_TO)があるときだけ送り、本文に氏名・位置・理由を入れない', { skip }, async () => {
  await withMail({ reportMailTo: 'ops@example.test' }, async (h2, mailer) => {
    const u = h2.mkUser();
    h2.accounts.updateUser(u.user.id, { name: '通報者テスト名' });
    const race = mkRace(h2, { venue: '江の島ヨットハーバー', venue_lat: 35.3, venue_lon: 139.48, name: '大会名テスト' });
    const r = await report(h2, u, { targetType: 'race', targetId: race, reason: '山田太郎が写っています 35.3,139.48' });
    assert.equal(r.status, 201);
    const { id } = await r.json();
    const before = mailer.sent.length;
    assert.equal(before, 1);
    const m = mailer.last('report');
    assert.equal(m.to, 'ops@example.test');
    assert.equal(m.kind, 'report');
    const text = `${m.text}`;
    assert.ok(text.includes(id) && text.includes(race));
    for (const secret of ['通報者テスト名', u.user.email, '山田太郎', '35.3', '139.48', '江の島', '大会名テスト', '写っています']) {
      assert.ok(!text.includes(secret), `本文に ${secret} が入っている`);
    }
  });
  // 送り先が無い起動(null・空)では送らない
  await withMail({ reportMailTo: null }, async (h2, mailer) => {
    const u = h2.mkUser();
    assert.equal((await report(h2, u, { targetType: 'race', targetId: mkRace(h2), reason: 'x' })).status, 201);
    assert.equal(mailer.sent.length, 0);
  });
  await withMail({ reportMailTo: '' }, async (h2, mailer) => {
    const u = h2.mkUser();
    assert.equal((await report(h2, u, { targetType: 'race', targetId: mkRace(h2), reason: 'x' })).status, 201);
    assert.equal(mailer.sent.length, 0);
  });
});

test('通知: 送信に失敗しても 201 で、通報は保存される(ログに例外のメッセージは出さない)', { skip }, async () => {
  const mailer = { async send() { throw new Error('SMTP 秘密の宛先 ops@example.test'); } };
  const logs = [];
  const orig = console.error;
  console.error = (...a) => { logs.push(a.join(' ')); };
  try {
    await withMail({ mailer, reportMailTo: 'ops@example.test' }, async (h2) => {
      const u = h2.mkUser();
      const r = await report(h2, u, { targetType: 'race', targetId: mkRace(h2), reason: 'x' });
      assert.equal(r.status, 201);
      assert.equal(nReports(h2), 1);
    });
  } finally { console.error = orig; }
  assert.ok(logs.length >= 1);
  assert.ok(!logs.join('\n').includes('ops@example.test'));
});

test('通知: 通報が 404・422 のときは送らない', { skip }, async () => {
  await withMail({ reportMailTo: 'ops@example.test' }, async (h2, mailer) => {
    const u = h2.mkUser();
    assert.equal((await report(h2, u, { targetType: 'race', targetId: 'nothing', reason: 'x' })).status, 404);
    assert.equal((await report(h2, u, { targetType: 'race', targetId: 'nothing', reason: '' })).status, 422);
    assert.equal(mailer.sent.length, 0);
  });
});

test('回数: 通報する人ごとに 1 時間 10 件まで。超えたら 429 で、保存もメールもしない。ほかの人と 1 時間後は通る', { skip }, async () => {
  const state = { now: clock };
  const mailer = createStubMailer();
  const h2 = await startApi({ mailer, reportMailTo: 'ops@example.test', authOptions: { now: () => state.now } });
  try {
    const u = h2.mkUser(); const other = h2.mkUser();
    const send = (who, targetId) => report(h2, who, { targetType: 'race', targetId, reason: 'x' });
    assert.equal((await send(u, 'nothing')).status, 404); // 受け付けなかったものは数えない
    const first = mkRace(h2);
    for (const id of [first, ...Array.from({ length: 8 }, () => mkRace(h2)), first]) assert.equal((await send(u, id)).status, 201); // 重複も数える
    const over = await send(u, mkRace(h2));
    assert.equal(over.status, 429);
    assert.equal((await over.json()).error.code, 'rate_limited');
    assert.equal(over.headers.get('retry-after'), '3600');
    assert.equal(nReports(h2), 10);
    assert.equal(mailer.sent.length, 9);
    // 別の人は通る。同時に送っても 10 件まで
    const ids = Array.from({ length: 15 }, () => mkRace(h2));
    const statuses = (await Promise.all(ids.map((id) => send(other, id)))).map((r) => r.status).sort();
    assert.deepEqual(statuses, [...Array(10).fill(201), ...Array(5).fill(429)]);
    assert.equal(mailer.sent.length, 19);
    state.now = clock + 3600_000 - 1;
    assert.equal((await send(u, first)).status, 429);
    state.now = clock + 3600_000;
    assert.equal((await send(u, mkRace(h2))).status, 201);
    assert.equal(mailer.sent.length, 20);
  } finally { await h2.close(); }
});

test('重複: 同じ人が同じ対象をもう一度通報すると、保存はするがメールは送らない。ほかの対象・ほかの人は送る', { skip }, async () => {
  await withMail({ reportMailTo: 'ops@example.test' }, async (h2, mailer) => {
    const u = h2.mkUser(); const w = h2.mkUser();
    const race = mkRace(h2);
    const send = (who, targetId, reason = 'x') => report(h2, who, { targetType: 'race', targetId, reason });
    assert.equal((await send(u, race)).status, 201);
    assert.equal((await send(u, race, '理由を変えてもう一度')).status, 201);
    assert.equal(nReports(h2), 2);
    assert.equal(mailer.sent.length, 1);
    assert.equal((await send(u, mkRace(h2))).status, 201);
    assert.equal((await send(w, race)).status, 201);
    assert.equal(nReports(h2), 4);
    assert.equal(mailer.sent.length, 3);
  });
});

// test/practice-day-counts-api.test.js — GET /api/practice-days の件数と場所(016): videoCount・commentCount・boatCount・venue。合成データのみ。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, T0 } from './helpers/apiHarness.js';

let h;
before(async () => { if (!skip) h = await startApi(); });
after(async () => { if (h) await h.close(); });

const orgH = (org) => ({ 'x-sailviz-org': org.id });
const list = async (u, scope, headers) => {
  const r = await h.call('GET', `/api/practice-days?scope=${scope}`, u?.tok, undefined, headers);
  assert.equal(r.status, 200);
  return r.json();
};
let vseq = 0;
const mkVideo = (org, uploader, over = {}) => {
  vseq += 1;
  return h.videos.create({
    id: `cvid_${vseq}`, orgId: org.id, practiceDate: '2026-10-26', uploaderUserId: uploader.user.id, originalName: `c${vseq}.mov`,
    recordedAt: 5_000 + vseq, durationS: 60, sizeBytes: 100, storage: 'r2', r2Key: `videos/${org.id}/c${vseq}.mp4`, status: 'ready', createdAt: 0, ...over,
  });
};
const addComment = (org, targetType, targetId, by, extra = {}) => h.comments.insert({
  orgId: org?.id ?? null, targetType, targetId, text: 'x', authorUserId: by.user.id, now: 1, ...(targetType === 'video' ? { positionMs: 100 } : {}), ...extra,
});

// 組織(a が管理者、b が部員)の 1 日: a の private(艇 4321)・b の org(艇 4322)・a の org(艇 4322)・a の public(艇 4323)。
async function scene() {
  const a = h.mkUser(); const b = h.mkUser(); const c = h.mkUser();
  const org = h.mkOrg(a, b);
  const rec = async (u, extra, t0) => (await h.recordFull(u, extra, orgH(org), t0));
  const priv = await rec(a, { visibility: 'private', boatNo: '4321' }, T0);
  const orgB = await rec(b, { visibility: 'org', boatNo: '4322' }, T0 + 3600_000);
  const orgA = await rec(a, { visibility: 'org', boatNo: '4322' }, T0 + 7200_000);
  const pub = await rec(a, { visibility: 'public', boatNo: '4323' }, T0 + 10_800_000);
  const pdId = priv.fin.attachedTo.id;
  return { a, b, c, org, pdId, ids: { priv: priv.s.id, orgB: orgB.s.id, orgA: orgA.s.id, pub: pub.s.id } };
}
const rowOf = (rows, id) => rows.find((x) => x.id === id);

test('一覧: 新しい項目(videoCount・commentCount・boatCount・venue)が全部の行に付く', { skip }, async () => {
  const u = h.mkUser();
  await h.recordFull(u, { visibility: 'private', boatNo: '77' });
  const [row] = await list(u, 'mine');
  assert.deepEqual(Object.keys(row).sort(), ['boatCount', 'commentCount', 'date', 'id', 'name', 'orgId', 'reflectionCount', 'sessionCount', 'venue', 'videoCount']);
  assert.equal(row.sessionCount, 1); assert.equal(row.boatCount, 1); assert.equal(row.videoCount, 0); assert.equal(row.commentCount, 0);
  // recordFull の点列(緯度 35.3000〜35.3004、経度 139.4800〜139.4804)の中心
  assert.deepEqual(row.venue, { lat: 35.3002, lon: 139.4802 });
});

test('boatCount は読める記録の艇番の種類数、sessionCount は読める記録の数', { skip }, async () => {
  const { a, b, c, org, pdId } = await scene();
  const asA = rowOf(await list(a, 'org', orgH(org)), pdId);
  assert.equal(asA.sessionCount, 4); assert.equal(asA.boatCount, 3); // 4321・4322・4323(4322 は 2 艇)
  const asB = rowOf(await list(b, 'org', orgH(org)), pdId);
  assert.equal(asB.sessionCount, 3); assert.equal(asB.boatCount, 2); // a の private が読めない
  // 組織の外は public だけ
  const asC = rowOf(await list(c, 'public'), pdId);
  assert.equal(asC.sessionCount, 1); assert.equal(asC.boatCount, 1);
  // 艇番が空の伴走艇は数えない
  await h.recordFull(a, { visibility: 'org', role: 'safety', boatNo: '', crew: [] }, orgH(org), T0 + 14_400_000);
  assert.equal(rowOf(await list(a, 'org', orgH(org)), pdId).boatCount, 3);
  assert.equal(rowOf(await list(a, 'org', orgH(org)), pdId).sessionCount, 5);
});

test('venue は読める記録の航跡の範囲(tracks.bounds)の外枠の中心。読める記録が無ければ null', { skip }, async () => {
  const { a, b, org, pdId, ids } = await scene();
  // 記録ごとに範囲を変える(b の org の記録を遠くへ、a の private は a にしか見えない)。
  const setBounds = (sid, bounds) => h.db.prepare('UPDATE tracks SET bounds = ? WHERE session_id = ?').run(JSON.stringify(bounds), sid);
  setBounds(ids.priv, { minLat: 10, maxLat: 10.2, minLon: 100, maxLon: 100.2 });
  setBounds(ids.orgB, { minLat: 35.4, maxLat: 35.5, minLon: 139.6, maxLon: 139.7 });
  const asA = rowOf(await list(a, 'org', orgH(org)), pdId);
  assert.deepEqual(asA.venue, { lat: 22.75, lon: 119.85 }); // 10〜35.5・100〜139.7
  const asB = rowOf(await list(b, 'org', orgH(org)), pdId);
  assert.deepEqual(asB.venue, { lat: 35.4, lon: 139.59 }); // 35.3〜35.5・139.48〜139.7
  // 壊れた範囲は無視、範囲が無い記録は無いものとして扱う
  setBounds(ids.orgB, null);
  h.db.prepare("UPDATE tracks SET bounds = 'oops' WHERE session_id = ?").run(ids.orgA);
  h.db.prepare('DELETE FROM tracks WHERE session_id = ?').run(ids.pub);
  assert.deepEqual(rowOf(await list(b, 'org', orgH(org)), pdId).venue, null);
  // 記録が全部 private で、部員に読める記録が無い日
  const solo = await h.recordFull(a, { visibility: 'private' }, orgH(org), T0 + 86_400_000);
  const day2 = solo.fin.attachedTo.id;
  const v2 = rowOf(await list(b, 'org', orgH(org)), day2);
  assert.equal(v2.sessionCount, 0); assert.equal(v2.boatCount, 0); assert.equal(v2.venue, null);
});

test('videoCount: 組織の部員には、その日の動画(アップロード中・失敗は除く)。組織の外には 0', { skip }, async () => {
  const { a, b, c, org, pdId } = await scene();
  mkVideo(org, a); mkVideo(org, b); mkVideo(org, a, { status: 'archived' });
  mkVideo(org, a, { status: 'uploading' }); mkVideo(org, a, { status: 'failed' });
  mkVideo(org, a, { practiceDate: '2026-10-27' }); // 別の日の動画
  assert.equal(rowOf(await list(a, 'org', orgH(org)), pdId).videoCount, 3);
  assert.equal(rowOf(await list(b, 'org', orgH(org)), pdId).videoCount, 3);
  assert.equal(rowOf(await list(c, 'public'), pdId).videoCount, 0);
  assert.equal(rowOf(await list(null, 'public'), pdId).videoCount, 0);
});

test('commentCount: 練習日・読める記録・読める動画のコメントの合計(読めない記録のコメントは数えない)', { skip }, async () => {
  const { a, b, c, org, pdId, ids } = await scene();
  const v = mkVideo(org, a);
  addComment(org, 'day', pdId, a); addComment(org, 'day', pdId, b);
  addComment(org, 'session', ids.priv, a); // a にしか読めない
  addComment(org, 'session', ids.orgB, b); addComment(org, 'session', ids.orgB, a);
  addComment(org, 'session', ids.pub, a);
  addComment(org, 'video', v.id, b); addComment(org, 'video', v.id, a);
  addComment(org, 'day', 'pd_other_day', a); // 別の日のコメントは混ざらない
  assert.equal(rowOf(await list(a, 'org', orgH(org)), pdId).commentCount, 2 + 1 + 2 + 1 + 2);
  assert.equal(rowOf(await list(b, 'org', orgH(org)), pdId).commentCount, 2 + 2 + 1 + 2);
  assert.equal(rowOf(await list(c, 'public'), pdId).commentCount, 1); // 公開の記録だけ(練習日のコメントはその組織の部員だけ、動画も部員だけ)
  // 未ログイン(コメントを読めない)は数えない
  assert.equal(rowOf(await list(null, 'public'), pdId).commentCount, 0);
});

test('件数の取得は、コメントの数に関わらず一定の問い合わせで、航跡の点列を読まない', { skip }, async () => {
  const { a, org, pdId, ids } = await scene();
  const v = mkVideo(org, a);
  const seen = [];
  const orig = h.db.prepare.bind(h.db);
  h.db.prepare = (sql) => { seen.push(String(sql)); return orig(sql); };
  // 点列を読む記録の窓口(track)と、軌跡の行を丸ごと読む csvNameOf は、一覧から呼ばれない
  const { track, csvNameOf } = h.sessions;
  h.sessions.track = () => { throw new Error('点列を読んだ'); };
  h.sessions.csvNameOf = () => { throw new Error('軌跡の行を読んだ'); };
  const run = async () => {
    seen.length = 0;
    const rows = await list(a, 'org', orgH(org));
    return { rows, sqls: [...seen] };
  };
  try {
    addComment(org, 'day', pdId, a);
    const few = await run();
    for (let i = 0; i < 60; i += 1) {
      addComment(org, ['day', 'session', 'video'][i % 3], [pdId, ids.orgB, v.id][i % 3], a);
    }
    const many = await run();
    assert.equal(rowOf(many.rows, pdId).commentCount, 61);
    const commentQueries = (sqls) => sqls.filter((s) => /\bFROM comments\b/i.test(s)).length;
    assert.ok(commentQueries(many.sqls) >= 1);
    assert.equal(commentQueries(many.sqls), commentQueries(few.sqls));
    assert.ok(commentQueries(many.sqls) <= 3, `comments への問い合わせ ${commentQueries(many.sqls)} 回`);
    // 航跡は範囲だけ読む(* や points を選ばない)
    for (const s of many.sqls.filter((x) => /\bFROM tracks\b/i.test(x))) {
      assert.ok(!/\*/.test(s) && !/\bpoints\b/i.test(s), s);
    }
  } finally {
    delete h.db.prepare;
    h.sessions.track = track; h.sessions.csvNameOf = csvNameOf;
  }
});

test('GET /api/practice-days/:id は今までの形のまま(件数は一覧だけ)', { skip }, async () => {
  const { a, org, pdId } = await scene();
  const r = await h.call('GET', `/api/practice-days/${pdId}`, a.tok, undefined, orgH(org));
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.deepEqual(Object.keys(body).sort(), ['practiceDay', 'reflections', 'sessions']);
});

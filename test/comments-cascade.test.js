// test/comments-cascade.test.js — 記録・動画を消したら、そのコメント(動画は race_videos も)を同じトランザクションで消す(016)。
// 消す経路: 記録の DELETE API・動画の DELETE API(videosRepo.deleteWithPurge)・退会で動画を外す(releaseUploader)・
//           Web の互換 API の練習の削除(dbRepo.deleteProject)・取込みのやり直し(importFromFiles --force-reimport)。合成データのみ。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApi, skip, T0 } from './helpers/apiHarness.js';

let h;
before(async () => { if (!skip) h = await startApi(); });
after(async () => { if (h) await h.close(); });

const orgH = (org) => ({ 'x-sailviz-org': org.id });
const count = (where, ...a) => Number(h.db.prepare(`SELECT COUNT(*) AS n FROM comments WHERE ${where}`).get(...a).n);
const cm = (org, targetType, targetId, by, text = 'x') => h.comments.insert({
  orgId: org?.id ?? null, targetType, targetId, text, authorUserId: by.user.id, now: 1, ...(targetType === 'video' ? { positionMs: 10 } : {}),
});
let vseq = 0;
const mkVideo = (org, uploader, over = {}) => {
  vseq += 1;
  return h.videos.create({
    id: `xvid_${vseq}`, orgId: org.id, practiceDate: '2026-10-26', uploaderUserId: uploader.user.id, originalName: `x${vseq}.mov`,
    recordedAt: 7_000 + vseq, durationS: 60, sizeBytes: 100, storage: 'r2', r2Key: `videos/${org.id}/x${vseq}.mp4`, status: 'ready', createdAt: 0, ...over,
  });
};
const share = (raceId, videoId, by) => h.db.prepare('INSERT INTO race_videos (race_id, video_id, shared_by_user_id, shared_at) VALUES (?, ?, ?, 1)').run(raceId, videoId, by.user.id);
const nShared = (videoId) => Number(h.db.prepare('SELECT COUNT(*) AS n FROM race_videos WHERE video_id = ?').get(videoId).n);

async function twoSessions() {
  const a = h.mkUser(); const b = h.mkUser();
  const org = h.mkOrg(a, b);
  const s1 = await h.recordFull(a, { visibility: 'org' }, orgH(org));
  const s2 = await h.recordFull(a, { visibility: 'org', boatNo: '4322' }, orgH(org), T0 + 3600_000);
  return { a, b, org, pdId: s1.fin.attachedTo.id, s1: s1.s.id, s2: s2.s.id };
}

test('記録の DELETE: その記録のコメントだけが消える(別の記録・練習日・動画のコメントは残る)', { skip }, async () => {
  const { a, b, org, pdId, s1, s2 } = await twoSessions();
  const v = mkVideo(org, a);
  cm(org, 'session', s1, a); cm(org, 'session', s1, b); cm(org, 'session', s2, b); cm(org, 'day', pdId, a); cm(org, 'video', v.id, b);
  assert.equal((await h.call('DELETE', `/api/sessions/${s1}`, a.tok, undefined, orgH(org))).status, 204);
  assert.equal(count("target_type = 'session' AND target_id = ?", s1), 0);
  assert.equal(count("target_type = 'session' AND target_id = ?", s2), 1);
  assert.equal(count("target_type = 'day' AND target_id = ?", pdId), 1);
  assert.equal(count("target_type = 'video' AND target_id = ?", v.id), 1);
  // 消えた記録のコメントは、一覧にも出ない
  const rows = (await (await h.call('GET', `/api/comments?dayId=${pdId}`, b.tok, undefined, orgH(org))).json()).comments;
  assert.deepEqual(rows.map((x) => x.targetType).sort(), ['day', 'session', 'video']);
});

test('動画の DELETE API: その動画のコメントと race_videos が消え、別の動画のものは残る', { skip }, async () => {
  const a = h.mkUser(); const b = h.mkUser();
  const org = h.mkOrg(a, b);
  const v1 = mkVideo(org, a); const v2 = mkVideo(org, a);
  cm(org, 'video', v1.id, a); cm(org, 'video', v1.id, b); cm(org, 'video', v2.id, b);
  share('race_x', v1.id, a); share('race_y', v1.id, a); share('race_x', v2.id, a);
  assert.equal((await h.call('DELETE', `/api/videos/${v1.id}`, a.tok, undefined, orgH(org))).status, 200);
  assert.equal(h.videos.get(v1.id), null);
  assert.equal(count("target_type = 'video' AND target_id = ?", v1.id), 0);
  assert.equal(nShared(v1.id), 0);
  assert.equal(count("target_type = 'video' AND target_id = ?", v2.id), 1);
  assert.equal(nShared(v2.id), 1);
  assert.ok(h.videos.getPurge(v1.id)); // 削除待ちには入る(実体の後始末は今までどおり)
});

test('動画の削除は 1 トランザクション: 削除待ちへの登録に失敗したら、コメントも race_videos も残る', { skip }, async () => {
  const a = h.mkUser();
  const org = h.mkOrg(a);
  const v = mkVideo(org, a);
  cm(org, 'video', v.id, a); share('race_x', v.id, a);
  // 削除待ちの行が既にあると、登録(video_purges の主キー)が失敗する
  h.db.prepare('INSERT INTO video_purges (video_id, r2_key, r2_upload_id, drive_file_id, was_archiving, archive_attempted, created_at) VALUES (?, NULL, NULL, NULL, 0, 0, 1)').run(v.id);
  assert.throws(() => h.videos.deleteWithPurge(v.id, 5));
  assert.equal(h.db.isTransaction, false);
  assert.ok(h.videos.get(v.id));
  assert.equal(count("target_type = 'video' AND target_id = ?", v.id), 1);
  assert.equal(nShared(v.id), 1);
});

test('退会で投稿者を外すとき: アップロード中・失敗の動画は消えてコメントも消え、使える動画とそのコメントは残る', { skip }, async () => {
  const a = h.mkUser(); const b = h.mkUser();
  const org = h.mkOrg(a, b);
  const up = mkVideo(org, a, { status: 'uploading', r2UploadId: 'UP' });
  const bad = mkVideo(org, a, { status: 'failed' });
  const ok = mkVideo(org, a);
  const others = mkVideo(org, b, { status: 'uploading', r2UploadId: 'UP2' });
  for (const v of [up, bad, ok, others]) { cm(org, 'video', v.id, b); share('race_x', v.id, b); }
  h.videos.releaseUploader(a.user.id, 9);
  for (const v of [up, bad]) {
    assert.equal(h.videos.get(v.id), null);
    assert.equal(count("target_type = 'video' AND target_id = ?", v.id), 0);
    assert.equal(nShared(v.id), 0);
  }
  for (const v of [ok, others]) {
    assert.ok(h.videos.get(v.id));
    assert.equal(count("target_type = 'video' AND target_id = ?", v.id), 1);
    assert.equal(nShared(v.id), 1);
  }
});

test('Web の互換 API で練習を削除: その日の記録のコメントと、練習日のコメントが消える(別の日・動画のコメントは残る)', { skip }, async () => {
  const { a, org, pdId, s1, s2 } = await twoSessions();
  const other = await h.recordFull(a, { visibility: 'org' }, orgH(org), T0 + 86_400_000 * 2);
  const v = mkVideo(org, a);
  cm(org, 'session', s1, a); cm(org, 'session', s2, a); cm(org, 'day', pdId, a); cm(org, 'video', v.id, a);
  cm(org, 'session', other.s.id, a); cm(org, 'day', other.fin.attachedTo.id, a);
  const r = await h.call('DELETE', `/api/projects/${encodeURIComponent(pdId)}`, a.tok, undefined, orgH(org));
  assert.equal(r.status, 200);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM practice_days WHERE id = ?').get(pdId).n, 0);
  assert.equal(count("target_type = 'session' AND target_id IN (?, ?)", s1, s2), 0);
  assert.equal(count("target_type = 'day' AND target_id = ?", pdId), 0);
  assert.equal(count("target_type = 'video' AND target_id = ?", v.id), 1);
  assert.equal(count("target_type = 'session' AND target_id = ?", other.s.id), 1);
  assert.equal(count("target_type = 'day' AND target_id = ?", other.fin.attachedTo.id), 1);
});

// ---- Web の互換 API の練習の削除: ほかの人のコメントが付いた練習は消さない(旧 video_comments と同じ保護) ----

const dayId = (id) => encodeURIComponent(id);
const canDelete = async (u, org, pdId) => (await (await h.call('GET', '/api/summaries', u.tok, undefined, orgH(org))).json()).find((r) => r.id === pdId)?.canDelete;
const delDay = (u, org, pdId) => h.call('DELETE', `/api/projects/${dayId(pdId)}`, u.tok, undefined, orgH(org));
const dayExists = (pdId) => h.db.prepare('SELECT COUNT(*) AS n FROM practice_days WHERE id = ?').get(pdId).n === 1;

test('Web の互換 API で練習を削除: ほかの人の練習日のコメントがあれば 403(消えない)。一覧の canDelete も false。消せば削除できる', { skip }, async () => {
  const { a, b, org, pdId, s1 } = await twoSessions();
  assert.equal(await canDelete(a, org, pdId), true);
  const other = cm(org, 'day', pdId, b, 'b の練習日コメント');
  cm(org, 'day', pdId, a, 'a の練習日コメント');
  cm(org, 'session', s1, a, 'a の記録コメント');
  assert.equal(await canDelete(a, org, pdId), false);
  assert.equal((await delDay(a, org, pdId)).status, 403);
  assert.ok(dayExists(pdId));
  assert.equal(count("target_type = 'day' AND target_id = ?", pdId), 2, 'コメントも消えない');
  assert.equal(count("target_type = 'session' AND target_id = ?", s1), 1);
  // b の側からも消せない(a の記録・コメントが混じる)
  assert.equal((await delDay(b, org, pdId)).status, 403);
  // ほかの人のコメントが無くなれば、本人のものだけの練習として消せる(自分のコメントは一緒に消える)
  h.comments.remove(other.id);
  assert.equal(await canDelete(a, org, pdId), true);
  assert.equal((await delDay(a, org, pdId)).status, 200);
  assert.ok(!dayExists(pdId));
  assert.equal(count("target_type = 'day' AND target_id = ?", pdId), 0);
  assert.equal(count("target_type = 'session' AND target_id = ?", s1), 0);
});

test('Web の互換 API で練習を削除: ほかの人の記録へのコメントがあっても 403(消えない)', { skip }, async () => {
  const { a, b, org, pdId, s1, s2 } = await twoSessions();
  const other = cm(org, 'session', s2, b, 'b の記録コメント');
  assert.equal(await canDelete(a, org, pdId), false);
  assert.equal((await delDay(a, org, pdId)).status, 403);
  assert.ok(dayExists(pdId));
  assert.equal(count("target_type = 'session' AND target_id = ?", s2), 1);
  h.comments.remove(other.id);
  cm(org, 'session', s1, a, 'a の記録コメント');
  assert.equal((await delDay(a, org, pdId)).status, 200);
  assert.ok(!dayExists(pdId));
});

test('Web の互換 API で練習を削除: 動画へのコメントは動画ごと残るので、ほかの人の動画コメントがあっても妨げない', { skip }, async () => {
  const { a, b, org, pdId } = await twoSessions();
  const v = mkVideo(org, a);
  cm(org, 'video', v.id, b, 'b の動画コメント');
  assert.equal(await canDelete(a, org, pdId), true);
  assert.equal((await delDay(a, org, pdId)).status, 200);
  assert.ok(!dayExists(pdId));
  assert.equal(count("target_type = 'video' AND target_id = ?", v.id), 1, '動画のコメントは残る');
});

test('別の練習日のコメントは、この練習の削除を妨げない(別の日・別の組織)', { skip }, async () => {
  const { a, b, org, pdId } = await twoSessions();
  const other = await h.recordFull(a, { visibility: 'org' }, orgH(org), T0 + 86_400_000 * 3);
  cm(org, 'day', other.fin.attachedTo.id, b, '別の日の b');
  cm(org, 'session', other.s.id, b, '別の日の記録の b');
  assert.equal(await canDelete(a, org, pdId), true);
  assert.equal((await delDay(a, org, pdId)).status, 200);
  assert.equal(count("target_type = 'day' AND target_id = ?", other.fin.attachedTo.id), 1);
  assert.equal(await canDelete(a, org, other.fin.attachedTo.id), false, '別の日は b のコメントがあるので消せない');
});

test('一覧の canDelete のための問い合わせは、コメントの数に関わらず一定', { skip }, async () => {
  const { a, org, pdId, s1 } = await twoSessions();
  const seen = [];
  const orig = h.db.prepare.bind(h.db);
  const run = async () => {
    seen.length = 0;
    h.db.prepare = (sql) => { seen.push(String(sql)); return orig(sql); };
    try { await canDelete(a, org, pdId); } finally { delete h.db.prepare; }
    return seen.filter((q) => /\bFROM comments\b/i.test(q)).length;
  };
  cm(org, 'day', pdId, a);
  const few = await run();
  for (let i = 0; i < 40; i += 1) cm(org, i % 2 ? 'day' : 'session', i % 2 ? pdId : s1, a);
  const many = await run();
  assert.ok(few >= 1);
  assert.equal(many, few);
});

test('取込みのやり直し(importFromFiles の forceReimport)で置き換わる練習の記録・練習日のコメントも消える', { skip }, async () => {
  const { openDb } = await import('../server/db/connection.js');
  const { migrate, loadMigrations } = await import('../server/db/migrate.js');
  const { importFromFiles } = await import('../server/db/importFromFiles.js');
  const { fileURLToPath } = await import('node:url');
  const dataDir = await mkdtemp(join(tmpdir(), 'sailviz-cascade-'));
  try {
    await mkdir(join(dataDir, 'projects'), { recursive: true });
    const proj = { version: 3, mode: 'absolute', accuracyFilter: true, crop: { start: 0, end: 0 }, events: [], marks: [], pins: [], videos: [], reflections: [],
      tracks: [{ id: 'Location.csv', name: '1', color: '#e6194B', visible: true,
        points: [{ t: 1, lat: 35.3, lon: 139.48, speed: 1 }, { t: 2, lat: 35.3001, lon: 139.4801, speed: 1 }],
        bounds: { minLat: 35.3, maxLat: 35.3001, minLon: 139.48, maxLon: 139.4801 } }] };
    await writeFile(join(dataDir, 'projects', 'sailviz-20260901-0900.sailviz.json'), JSON.stringify(proj));
    const db = openDb(':memory:');
    migrate(db, loadMigrations(fileURLToPath(new URL('../server/db/migrations/', import.meta.url))), 1000);
    db.prepare("INSERT INTO orgs (id, name, created_at) VALUES ('org_t', 'T', 1)").run();
    importFromFiles({ db, dataDir, now: 42, orgId: 'org_t' });
    const pd = db.prepare('SELECT id FROM practice_days').get().id;
    const sid = db.prepare('SELECT id FROM rec_sessions WHERE practice_day_id = ?').get(pd).id;
    const put = (type, id) => db.prepare("INSERT INTO comments (id, org_id, target_type, target_id, text, author_user_id, created_at, updated_at) VALUES (?, 'org_t', ?, ?, 'x', 'u1', 1, 1)").run(`cm_${type}`, type, id);
    put('day', pd); put('session', sid);
    db.prepare("INSERT INTO practice_shares (id, token, practice_day_id, created_by_user_id, scope, permission, revoked_at, created_at) VALUES ('sh_a', 'tok_a', ?, 'u1', 'own', 'view', NULL, 1), ('sh_keep', 'tok_k', 'pd_other', 'u1', 'own', 'view', NULL, 1)").run(pd);
    db.prepare("INSERT INTO practice_share_grants (share_id, user_id, granted_at) VALUES ('sh_a', 'u2', 1), ('sh_keep', 'u2', 1)").run();
    db.prepare("INSERT INTO comments (id, org_id, target_type, target_id, text, author_user_id, created_at, updated_at) VALUES ('cm_keep', 'org_t', 'day', 'pd_other', 'x', 'u1', 1, 1)").run();
    importFromFiles({ db, dataDir, now: 99, orgId: 'org_t', forceReimport: true });
    assert.deepEqual(db.prepare('SELECT id FROM comments ORDER BY id').all().map((r) => r.id), ['cm_keep']);
    assert.deepEqual(db.prepare('SELECT id FROM practice_shares ORDER BY id').all().map((r) => r.id), ['sh_keep']); // 置き換わる練習日の共有リンクと許可も消える
    assert.deepEqual(db.prepare('SELECT share_id FROM practice_share_grants ORDER BY share_id').all().map((r) => r.share_id), ['sh_keep']);
    db.close();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

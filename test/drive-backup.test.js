// test/drive-backup.test.js — 部の Drive への自動バックアップ。R2/Drive は偽物、DB は :memory:。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skip, openVideos } from './helpers/videosDb.js';
import { startApi, T0 } from './helpers/apiHarness.js';
import { backupFolderNames, findInFolder, isDayFolder } from '../server/domain/driveBackup.js';
import { CHUNK, createDriveBackupRunner, runDriveBackup } from '../server/jobs/driveBackup.js';
import { runPurge } from '../server/jobs/purgeVideos.js';

const HOUR = 3600_000; const STALE = 2 * HOUR; const NOW = 100 * HOUR;
const FOLDER = 'application/vnd.google-apps.folder';
const target = { orgId: 'o_a', folderId: 'ROOT' };
const tick = () => new Promise((r) => setTimeout(r, 10));

// 木構造の偽 Drive。
function fakeDrive() {
  const d = { files: new Map(), n: 0, chunks: [], gate: null, failPut: false, sizeOff: 0 };
  d.add = (parent, name, over = {}) => {
    const f = { id: `f${++d.n}`, parent, name, mimeType: 'video/quicktime', size: 999, createdMs: 0, videoId: null, durationMs: null, ...over };
    d.files.set(f.id, f); return f.id;
  };
  d.folder = (parent, name) => d.add(parent, name, { mimeType: FOLDER, size: null });
  d.listChildren = async (p) => [...d.files.values()].filter((f) => f.parent === p);
  d.ensureFolder = async (name, p) => (await d.listChildren(p)).find((f) => f.mimeType === FOLDER && f.name === name)?.id ?? d.folder(p, name);
  d.startResumable = async (a) => { d.start = a; return a; };
  d.putChunk = async (a, { end, total, body }) => {
    if (d.gate) await d.gate;
    if (d.failPut) throw new Error('drive down');
    d.chunks.push(body.length);
    return end + 1 < total ? { done: false } : { done: true, fileId: d.add(a.parentId, a.name, { mimeType: a.mimeType, size: a.size, videoId: a.videoId, durationMs: a.durationMs }) };
  };
  d.getSize = async (id) => d.files.get(id).size + d.sizeOff;
  d.names = (p) => [...d.files.values()].filter((f) => f.parent === p).map((f) => f.name);
  return d;
}
const fakeR2 = () => {
  const r2 = { deleted: [], cancelled: 0 };
  r2.sizes = {};
  r2.getStream = async (key) => ({ body: (async function* () { let n = r2.sizes[key] ?? 100; while (n > 0) { const k = Math.min(n, 3_000_001); yield new Uint8Array(k); n -= k; } })() });
  r2.del = async (k) => { r2.deleted.push(k); };
  r2.abortMultipart = async () => {};
  return r2;
};
const add = (videos, over = {}) => videos.create({
  id: 'v1', orgId: 'o_a', practiceDate: '2026-12-20', uploaderUserId: 'u1', originalName: 'IMG_0001.MOV', recordedAt: 1000,
  durationS: 60.2, sizeBytes: 100, storage: 'r2', r2Key: `k/${over.id ?? 'v1'}`, status: 'ready', createdAt: NOW, ...over,
});
const mk = async () => {
  const { videos } = await openVideos(); const drive = fakeDrive(); const r2 = fakeR2();
  const year = drive.folder('ROOT', '2026練習');
  const t = { videos, drive, r2, year, now: NOW };
  t.run = (over = {}) => runDriveBackup({ videos, r2, drive, target, staleMs: STALE, now: () => t.now, ...over });
  return t;
};
const NONE = { copied: [], present: [], deferred: [], skipped: [], failed: [] };

test('日付フォルダ: 作る名前と、手で作った名前の揺れ', () => {
  assert.deepEqual(backupFolderNames('2026-12-20'), { year: '2026練習', day: '12/20(日)', month: 12, date: 20 });
  assert.equal(backupFolderNames('2027-01-03').day, '1/3(日)');
  for (const n of ['12/5(土)', '12/5', '12/05（土）', '12 5（土）', '12月5日', '１２/５(土) レース']) assert.ok(isDayFolder(n, '2026-12-05'), n);
  for (const n of ['12/50', '12/15(火)', '2/5(木)', '11/5(木)', '仮置き', '1/25']) assert.ok(!isDayFolder(n, '2026-12-05'), n);
});

test('同じ動画の見分け方: 名前と長さ。大きさ(元の画質か 720p か)は見ない', () => {
  const v = { id: 'v1', originalName: 'IMG_0001.MOV', durationS: 60.2, sizeBytes: 100 };
  const f = (over) => ({ id: 'x', name: 'IMG_0001.MOV', mimeType: 'video/quicktime', size: 999, createdMs: 0, videoId: null, durationMs: 60_900, ...over });
  assert.deepEqual(findInFolder([f()], v, NOW), { kind: 'present' });
  assert.deepEqual(findInFolder([f({ name: 'img_0001 (1).mp4' })], v, NOW), { kind: 'present' });
  assert.deepEqual(findInFolder([f({ durationMs: 90_000 })], v, NOW), { kind: 'missing' }, '別の端末の同じ番号');
  assert.deepEqual(findInFolder([f({ name: 'IMG_0002.MOV' })], v, NOW), { kind: 'missing' });
  assert.deepEqual(findInFolder([f({ durationMs: null, createdMs: NOW - HOUR })], v, NOW), { kind: 'unknown' });
  assert.deepEqual(findInFolder([f({ durationMs: null, createdMs: NOW - 25 * HOUR })], v, NOW), { kind: 'missing' });
  assert.deepEqual(findInFolder([f({ videoId: 'v1', size: 100 })], v, NOW), { kind: 'copied', fileId: 'x' });
  assert.deepEqual(findInFolder([f({ videoId: 'v1', size: 99 })], v, NOW), { kind: 'broken', fileId: 'x' });
  assert.deepEqual(findInFolder([f({ id: 'a', videoId: 'v1', size: 99 }), f({ videoId: 'v1', size: 100 })], v, NOW), { kind: 'copied', fileId: 'x' });
});

test('フォルダに無い: 日付フォルダを作って写し、R2 は残す', { skip }, async () => {
  const t = await mk(); add(t.videos);
  const events = [];
  assert.deepEqual(await t.run({ onProgress: (e) => events.push(e) }), { ...NONE, copied: ['v1'] });
  assert.deepEqual(events, [{ outcome: 'copied' }]);
  assert.deepEqual(t.drive.names(t.year), ['12/20(日)']);
  assert.equal(t.drive.start.name, 'IMG_0001.mp4');
  const v = t.videos.get('v1');
  assert.deepEqual([v.status, v.storage, v.driveBackup, v.driveBackupAt], ['ready', 'r2', 'copied', NOW]);
  assert.equal(t.drive.files.get(v.driveFileId).size, 100);
  assert.deepEqual(t.r2.deleted, []);
  assert.deepEqual(await t.run(), NONE, '2 回目は何もしない');
});

test('部員が作った日付フォルダに入れる。ほかの組織・まだ送信中の動画は触らない', { skip }, async () => {
  const t = await mk(); const day = t.drive.folder(t.year, '12/20');
  add(t.videos); add(t.videos, { id: 'v2', orgId: 'o_b' }); add(t.videos, { id: 'v3', originalName: 'b', status: 'uploading' });
  assert.deepEqual((await t.run()).copied, ['v1']);
  assert.deepEqual(t.drive.names(t.year), ['12/20']);
  assert.deepEqual(t.drive.names(day), ['IMG_0001.mp4']);
});

test('部員が入れた同じ動画がある(中のフォルダでも): 写さない。アプリで消しても部員のファイルは消えない', { skip }, async () => {
  const t = await mk(); const day = t.drive.folder(t.year, '12/20(日)');
  const theirs = t.drive.add(t.drive.folder(day, '1年'), 'IMG_0001.MOV', { durationMs: 60_200 });
  add(t.videos);
  assert.deepEqual(await t.run(), { ...NONE, present: ['v1'] });
  assert.equal(t.videos.get('v1').driveFileId, null);
  t.videos.deleteWithPurge('v1', NOW);
  assert.deepEqual(await runPurge({ videos: t.videos, r2: t.r2 }), { purged: 1, failed: 0 });
  assert.ok(t.drive.files.has(theirs));
});

test('サーバが写した動画をアプリで消しても、Drive の写しは残る', { skip }, async () => {
  const t = await mk(); add(t.videos); await t.run();
  const { driveFileId } = t.videos.get('v1');
  t.videos.deleteWithPurge('v1', NOW);
  await runPurge({ videos: t.videos, r2: t.r2 });
  assert.ok(t.drive.files.has(driveFileId));
  assert.deepEqual(t.r2.deleted, ['k/v1']);
  assert.equal(t.videos.getPurge('v1'), null);
});

test('長さがまだ分からない同名の動画: 保留して、分かってから決める', { skip }, async () => {
  const t = await mk(); const day = t.drive.folder(t.year, '12/20(日)');
  const id = t.drive.add(day, 'IMG_0001.MOV', { createdMs: NOW - HOUR });
  add(t.videos);
  assert.deepEqual(await t.run(), { ...NONE, deferred: ['v1'] });
  t.drive.files.get(id).durationMs = 60_000;
  assert.deepEqual((await t.run()).present, ['v1']);
});

test('失敗しても次の動画へ進み、あとでやり直せる', { skip }, async () => {
  const t = await mk(); add(t.videos);
  t.drive.failPut = true;
  assert.match((await t.run()).failed[0].reason, /drive down/);
  t.drive.failPut = false;
  t.r2.sizes['k/v1'] = 50; // R2 の本文が短い
  assert.match((await t.run()).failed[0].reason, /did not complete/);
  t.r2.sizes['k/v1'] = 100;
  add(t.videos, { id: 'v2', originalName: 'IMG_0002.MOV' });
  assert.deepEqual((await t.run()).copied, ['v1', 'v2']);
});

test('8 MiB ずつ送る', { skip }, async () => {
  const t = await mk(); const size = 2 * CHUNK + 5; t.r2.sizes['k/v1'] = size;
  add(t.videos, { sizeBytes: size });
  await t.run();
  assert.deepEqual(t.drive.chunks, [CHUNK, CHUNK, 5]);
});

test('同時に 2 つ走っても 1 つだけ写す。止まった確保は時間がたてば拾い直す', { skip }, async () => {
  const t = await mk(); add(t.videos);
  const [a, b] = await Promise.all([t.run(), t.run()]);
  assert.equal(a.copied.length + b.copied.length, 1);
  add(t.videos, { id: 'v2', originalName: 'x.mov' });
  t.videos.claimBackup('v2', NOW, 0);
  t.now = NOW + HOUR; assert.deepEqual(await t.run(), NONE);
  t.now = NOW + 3 * HOUR; assert.deepEqual((await t.run()).copied, ['v2']);
});

test('大きさが違う写しができた: 消さず、写し直して増やしもせず、失敗として知らせ続ける', { skip }, async () => {
  const t = await mk(); add(t.videos);
  t.drive.sizeOff = -1;
  assert.match((await t.run()).failed[0].reason, /size 99 != 100/);
  const copies = () => [...t.drive.files.values()].filter((f) => f.videoId === 'v1');
  copies()[0].size = 99; t.drive.sizeOff = 0;
  for (let i = 0; i < 2; i++) assert.match((await t.run()).failed[0].reason, /different size/);
  assert.equal(copies().length, 1);
  t.drive.files.delete(copies()[0].id); // 人が Drive で消した
  assert.deepEqual((await t.run()).copied, ['v1']);
});

test('写している間に利用者が消した: できた写しは Drive に残り、R2 は片づく', { skip }, async () => {
  const t = await mk(); add(t.videos);
  let open; t.drive.gate = new Promise((r) => { open = r; });
  const run = t.run(); await tick();
  t.videos.deleteWithPurge('v1', NOW);
  assert.deepEqual(await runPurge({ videos: t.videos, r2: t.r2 }), { purged: 1, failed: 0 });
  open(); assert.deepEqual(await run, { ...NONE, skipped: ['v1'] });
  assert.equal([...t.drive.files.values()].filter((f) => f.videoId === 'v1').length, 1);
  assert.equal(t.videos.getPurge('v1'), null);
});

test('runner: 同時に 1 つだけ。走っている間に頼まれたらもう 1 回。残りがあれば間を空けてやり直す', async () => {
  let n = 0; let open; let gate = new Promise((r) => { open = r; });
  let results = [];
  const r = createDriveBackupRunner({ run: async () => { n += 1; await gate; return results.shift() ?? NONE; }, retryMs: 5, log: () => {} });
  const a = r.start(); const b = r.start();
  assert.equal(a, b);
  open(); await a;
  assert.equal(n, 2);
  results = [{ ...NONE, failed: [{ id: 'x', reason: 'y' }] }];
  await r.start(); assert.equal(n, 3);
  await new Promise((ok) => setTimeout(ok, 40));
  assert.equal(n, 4, '1 回だけやり直した');
  r.stop();
});

test('runner: 起こす側が失敗したら、その場で走らせる', async () => {
  let n = 0;
  const run = async () => { n += 1; return NONE; };
  createDriveBackupRunner({ run, wake: async () => {}, log: () => {} }).kick(); await tick();
  assert.equal(n, 0);
  createDriveBackupRunner({ run, wake: async () => { throw new Error('x'); }, log: () => {} }).kick(); await tick();
  assert.equal(n, 1);
});

test('API: アップロードを確定すると、ボタンを押さなくても Drive に写る。応答は待たせない', { skip }, async () => {
  const puts = [];
  const r2 = {
    accountId: 'a', bucket: 'b', accessKeyId: 'k', secretAccessKey: 's',
    fetch: async (url, init = {}) => {
      const u = new URL(url);
      if (init.method === 'POST' && u.searchParams.has('uploads')) return new Response('<X><UploadId>UP</UploadId></X>');
      if (init.method === 'GET' && u.searchParams.has('uploadId')) return new Response('<ListPartsResult><IsTruncated>false</IsTruncated><Part><PartNumber>1</PartNumber><ETag>"e"</ETag><Size>100</Size></Part></ListPartsResult>');
      if (init.method === 'POST') return new Response('<CompleteMultipartUploadResult><Key>k</Key></CompleteMultipartUploadResult>');
      return new Response(new Uint8Array(100));
    },
  };
  const json = (o, init) => new Response(JSON.stringify(o), init);
  const drive = {
    clientId: 'c', clientSecret: 's', refreshToken: 'r',
    fetch: async (url, init = {}) => {
      if (url.includes('oauth2')) return json({ access_token: 'T', expires_in: 3600 });
      if (url.includes('uploadType=resumable')) { puts.push(JSON.parse(init.body)); return new Response('', { headers: { location: 'https://up.example.test/1' } }); }
      if (url.startsWith('https://up.')) return json({ id: 'F1' }, { status: 201 });
      if (init.method === 'POST') return json({ id: `folder-${JSON.parse(init.body).name}` });
      if (url.includes('/files/F1')) return json({ size: '100' });
      return json({ files: [] });
    },
  };
  const driveBackup = { orgId: '', folderId: 'ROOT' };
  const h = await startApi({ r2, drive, driveBackup });
  try {
    const a = h.mkUser(); const m = h.mkUser(); const org = h.mkOrg(a, m); driveBackup.orgId = org.id;
    const made = await (await h.call('POST', '/api/videos', m.tok, { orgId: org.id, practiceDate: '2026-10-26', originalName: 'IMG_1.MOV', recordedAt: T0, durationS: 5, sizeBytes: 100 })).json();
    const r = await h.call('POST', `/api/videos/${made.video.id}/complete`, m.tok);
    assert.equal(r.status, 200);
    for (let i = 0; i < 50 && h.videos.get(made.video.id).driveBackup == null; i++) await tick();
    const v = h.videos.get(made.video.id);
    assert.deepEqual([v.driveBackup, v.driveFileId, v.status], ['copied', 'F1', 'ready']);
    assert.deepEqual([puts[0].name, puts[0].parents], ['IMG_1.mp4', ['folder-10/26(月)']]);
  } finally { await h.close(); }
});

test('API: /api/jobs/drive-backup は JOB_TOKEN が要る。応答は件数だけ', { skip }, async () => {
  const prev = process.env.JOB_TOKEN; process.env.JOB_TOKEN = 'job-secret';
  const down = async () => new Response('', { status: 500 });
  const r2 = { accountId: 'a', bucket: 'b', accessKeyId: 'k', secretAccessKey: 's', fetch: down };
  const drive = { clientId: 'c', clientSecret: 's', refreshToken: 'r', fetch: down };
  const errs = console.error; console.error = () => {};
  try {
    let h = await startApi({ r2, drive, driveBackup: { orgId: 'o_a', folderId: 'ROOT' } });
    add(h.videos, { id: 'vid-secret' });
    assert.equal((await h.call('POST', '/api/jobs/drive-backup', 'wrong')).status, 401);
    const text = await (await h.call('POST', '/api/jobs/drive-backup', 'job-secret')).text();
    assert.equal(text.trim(), 'summary copied=0 present=0 deferred=0 skipped=0 failed=1 status=fail');
    await h.close();
    h = await startApi({ r2, drive, driveBackup: null });
    assert.equal((await h.call('POST', '/api/jobs/drive-backup', 'job-secret')).status, 503);
    await h.close();
  } finally { console.error = errs; if (prev === undefined) delete process.env.JOB_TOKEN; else process.env.JOB_TOKEN = prev; }
});

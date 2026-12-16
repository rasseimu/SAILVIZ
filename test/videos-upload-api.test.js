// test/videos-upload-api.test.js — 動画アップロード API(S6.2)。R2 は fake fetch。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, T0 } from './helpers/apiHarness.js';

const MiB = 1024 * 1024;
const R2 = { accountId: 'acc', bucket: 'bkt', accessKeyId: 'AK', secretAccessKey: 'SK' };

// 最小の R2 もどき: multipart の開始・parts 一覧・完了だけ。
const fakeR2 = () => {
  const st = { parts: new Map(), sizes: new Map(), completed: null, calls: [], gone: false, objectSize: null, n: 0, abortFail: false };
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    st.calls.push(`${init.method} ${u.pathname}${u.search}`);
    // gone: 前の complete が R2 では通った(マルチパートはもう無い)。HEAD は objectSize(null なら 404)。
    if (init.method === 'HEAD') {
      return st.objectSize == null ? new Response(null, { status: 404 }) : new Response(null, { status: 200, headers: { 'content-length': String(st.objectSize) } });
    }
    if (st.gone && u.searchParams.has('uploadId')) {
      return new Response('<?xml version="1.0"?><Error><Code>NoSuchUpload</Code></Error>', { status: 404 });
    }
    if (init.method === 'POST' && u.searchParams.has('uploads')) {
      st.n += 1;
      return new Response(`<InitiateMultipartUploadResult><UploadId>UP-${st.n}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (init.method === 'DELETE' && u.searchParams.has('uploadId')) {
      if (st.abortFail) return new Response('<Error><Code>InternalError</Code></Error>', { status: 500 });
      st.parts.clear();
      return new Response(null, { status: 204 });
    }
    if (init.method === 'GET' && u.searchParams.has('uploadId')) {
      const ps = [...st.parts].sort((a, b) => a[0] - b[0]).map(([n, e]) => `<Part><PartNumber>${n}</PartNumber><ETag>"${e}"</ETag><Size>${st.sizes.get(n) ?? (n === 3 ? 4 * MiB : 8 * MiB)}</Size></Part>`);
      return new Response(`<ListPartsResult><IsTruncated>false</IsTruncated>${ps.join('')}</ListPartsResult>`);
    }
    if (init.method === 'POST' && u.searchParams.has('uploadId')) {
      st.completed = init.body;
      return new Response('<CompleteMultipartUploadResult><Key>k</Key></CompleteMultipartUploadResult>');
    }
    return new Response('', { status: 500 });
  };
  return { st, fetch };
};

const setup = async ({ r2cfg = R2 } = {}) => {
  const f = fakeR2();
  const t = await startApi({ r2: r2cfg && { ...r2cfg, fetch: f.fetch } });
  const a = t.mkUser(); const b = t.mkUser(); const out = t.mkUser();
  const org = t.mkOrg(a, b);
  const body = (over = {}) => ({
    orgId: org.id, practiceDate: '2026-10-26', originalName: 'IMG_0001.MOV', recordedAt: T0, durationS: 12.5, sizeBytes: 20 * MiB, ...over,
  });
  return { t, f, a, b, out, org, body };
};

test('non-member gets 404; unauthenticated 401', { skip }, async () => {
  const { t, out, a, body } = await setup();
  try {
    assert.equal((await t.call('POST', '/api/videos', out.tok, body())).status, 404);
    assert.equal((await t.call('POST', '/api/videos', null, body())).status, 401);
    const r = await t.call('POST', '/api/videos', a.tok, body());
    const { video } = await r.json();
    assert.equal((await t.call('GET', `/api/videos/${video.id}/parts`, out.tok)).status, 404);
    assert.equal((await t.call('POST', `/api/videos/${video.id}/complete`, out.tok)).status, 404);
  } finally { await t.close(); }
});

test('creates a row in uploading with 3 parts for 20 MiB', { skip }, async () => {
  const { t, a, body } = await setup();
  try {
    const r = await t.call('POST', '/api/videos', a.tok, body());
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.uploadId, 'UP-1');
    assert.equal(j.partSize, 8388608);
    assert.deepEqual(j.parts.map((p) => p.partNumber), [1, 2, 3]);
    const u = new URL(j.parts[0].url);
    assert.equal(u.searchParams.get('partNumber'), '1');
    assert.equal(u.searchParams.get('uploadId'), 'UP-1');
    assert.equal(u.searchParams.get('X-Amz-Expires'), '43200');
    const row = t.videos.get(j.video.id);
    assert.equal(row.status, 'uploading');
    assert.equal(row.r2UploadId, 'UP-1');
    assert.equal(row.r2Key, `videos/${row.orgId}/2026-10-26/${j.video.id}.mp4`);
    assert.equal(row.uploaderUserId, a.user.id);
    assert.equal(row.sizeBytes, 20 * MiB);
    assert.equal(j.video.status, 'uploading');
    assert.equal('r2Key' in j.video, false);
  } finally { await t.close(); }
});

test('invalid body is 422', { skip }, async () => {
  const { t, a, body } = await setup();
  try {
    for (const bad of [{ sizeBytes: 0 }, { practiceDate: '2026/10/26' }, { originalName: '' }, { recordedAt: 'x' }, { durationS: -1 }]) {
      assert.equal((await t.call('POST', '/api/videos', a.tok, body(bad))).status, 422, JSON.stringify(bad));
    }
  } finally { await t.close(); }
});

test('duplicate returns the same id and only the missing parts', { skip }, async () => {
  const { t, f, a, body } = await setup();
  try {
    const first = await (await t.call('POST', '/api/videos', a.tok, body())).json();
    f.st.parts.set(1, 'e1');
    const second = await (await t.call('POST', '/api/videos', a.tok, body())).json();
    assert.equal(second.video.id, first.video.id);
    assert.deepEqual(second.parts.map((p) => p.partNumber), [2, 3]);
    assert.equal(f.st.calls.filter((c) => c.startsWith('POST') && c.includes('uploads=')).length, 1);
  } finally { await t.close(); }
});

test('duplicate of a non-uploading video returns no parts', { skip }, async () => {
  const { t, f, a, body } = await setup();
  try {
    const first = await (await t.call('POST', '/api/videos', a.tok, body())).json();
    t.videos.setStatus(first.video.id, 'uploading', 'ready', { r2UploadId: null });
    const second = await (await t.call('POST', '/api/videos', a.tok, body())).json();
    assert.equal(second.video.id, first.video.id);
    assert.deepEqual(second.parts, []);
    assert.equal(second.video.status, 'ready');
    void f;
  } finally { await t.close(); }
});

test('parts lists only missing, uploader only', { skip }, async () => {
  const { t, f, a, b, body } = await setup();
  try {
    const { video } = await (await t.call('POST', '/api/videos', a.tok, body())).json();
    f.st.parts.set(1, 'e1'); f.st.parts.set(3, 'e3');
    const r = await t.call('GET', `/api/videos/${video.id}/parts`, a.tok);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.deepEqual(j.done, [1, 3]);
    assert.deepEqual(j.parts.map((p) => p.partNumber), [2]);
    // 同じ組織でもアップロードした本人以外は 404。
    assert.equal((await t.call('GET', `/api/videos/${video.id}/parts`, b.tok)).status, 404);
  } finally { await t.close(); }
});

test('complete sets ready using listParts etags and clears upload id', { skip }, async () => {
  const { t, f, a, body } = await setup();
  try {
    const { video } = await (await t.call('POST', '/api/videos', a.tok, body())).json();
    f.st.parts.set(1, 'e1'); f.st.parts.set(2, 'e2');
    const early = await t.call('POST', `/api/videos/${video.id}/complete`, a.tok, { parts: [{ partNumber: 3, etag: 'client' }] });
    assert.equal(early.status, 409);
    assert.equal(t.videos.get(video.id).status, 'uploading');
    f.st.parts.set(3, 'e3');
    const r = await t.call('POST', `/api/videos/${video.id}/complete`, a.tok, { parts: [{ partNumber: 1, etag: 'client-lie' }] });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).video.status, 'ready');
    const row = t.videos.get(video.id);
    assert.equal(row.status, 'ready');
    assert.equal(row.r2UploadId, null);
    assert.match(f.st.completed, /<ETag>"e1"<\/ETag>/);
    assert.doesNotMatch(f.st.completed, /client/);
    // 再送しても ready のまま 200。
    assert.equal((await t.call('POST', `/api/videos/${video.id}/complete`, a.tok)).status, 200);
  } finally { await t.close(); }
});

test('complete triggers detection', { skip }, async () => {
  const { t, f, a, body } = await setup();
  try {
    const { video } = await (await t.call('POST', '/api/videos', a.tok, body())).json();
    // 手動の対象は判定で触らないので、自動に戻した状態(source=auto)に、わざと誤った対象を入れておく。
    t.videos.setTarget(video.id, { targetSessionId: 'stale', confidence: 'high', alsoInShot: [], source: 'auto', filmedFromSessionId: null });
    for (const n of [1, 2, 3]) f.st.parts.set(n, `e${n}`);
    const r = await t.call('POST', `/api/videos/${video.id}/complete`, a.tok);
    assert.equal(r.status, 200);
    // 伴走艇の記録が無い → 判定し直されて none。
    const row = t.videos.get(video.id);
    assert.equal(row.targetSessionId, null);
    assert.equal(row.targetConfidence, 'none');
    assert.equal((await r.json()).video.targetConfidence, 'none');
  } finally { await t.close(); }
});

test('503 video_storage_unavailable when r2 is unconfigured', { skip }, async () => {
  const { t, a, body } = await setup({ r2cfg: null });
  try {
    const r = await t.call('POST', '/api/videos', a.tok, body());
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error.code, 'video_storage_unavailable');
  } finally { await t.close(); }
});

test('complete with a wrong part size is 409 upload_size_mismatch and stays uploading', { skip }, async () => {
  const { t, f, a, body } = await setup();
  try {
    const { video } = await (await t.call('POST', '/api/videos', a.tok, body())).json();
    for (const n of [1, 2, 3]) f.st.parts.set(n, `e${n}`);
    f.st.sizes.set(2, 9 * MiB); // 最後以外が 8 MiB でない
    let r = await t.call('POST', `/api/videos/${video.id}/complete`, a.tok);
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error.code, 'upload_size_mismatch');
    f.st.sizes.delete(2); f.st.sizes.set(3, 5 * MiB); // 合計が申告と違う
    r = await t.call('POST', `/api/videos/${video.id}/complete`, a.tok);
    assert.equal(r.status, 409);
    assert.equal(t.videos.get(video.id).status, 'uploading');
    assert.equal(f.st.completed, null);
  } finally { await t.close(); }
});

test('complete after a lost R2 complete response: object present at full size -> ready and detection runs', { skip }, async () => {
  const { t, f, a, body } = await setup();
  try {
    const { video } = await (await t.call('POST', '/api/videos', a.tok, body())).json();
    t.videos.setTarget(video.id, { targetSessionId: 'stale', confidence: 'high', alsoInShot: [], source: 'auto', filmedFromSessionId: null });
    f.st.gone = true; f.st.objectSize = 20 * MiB;
    const r = await t.call('POST', `/api/videos/${video.id}/complete`, a.tok);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).video.status, 'ready');
    const row = t.videos.get(video.id);
    assert.equal(row.status, 'ready'); assert.equal(row.r2UploadId, null);
    assert.equal(row.targetConfidence, 'none'); // onVideoReady が走った
    assert.ok(f.st.calls.some((c) => c.startsWith('HEAD ')));
  } finally { await t.close(); }
});

test('complete after NoSuchUpload with a missing or short object is 409 and stays uploading', { skip }, async () => {
  const { t, f, a, body } = await setup();
  try {
    const { video } = await (await t.call('POST', '/api/videos', a.tok, body())).json();
    f.st.gone = true; f.st.objectSize = null;
    let r = await t.call('POST', `/api/videos/${video.id}/complete`, a.tok);
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error.code, 'upload_lost');
    f.st.objectSize = 20 * MiB - 1;
    r = await t.call('POST', `/api/videos/${video.id}/complete`, a.tok);
    assert.equal(r.status, 409);
    assert.equal(t.videos.get(video.id).status, 'uploading');
  } finally { await t.close(); }
});

const parts3 = (f) => { for (const n of [1, 2, 3]) f.st.parts.set(n, `e${n}`); };

test('dup create with lost multipart -> 409 upload_lost', { skip }, async () => {
  const { t, f, a, body } = await setup();
  try {
    assert.equal((await t.call('POST', '/api/videos', a.tok, body())).status, 200);
    f.st.gone = true;
    const r = await t.call('POST', '/api/videos', a.tok, body());
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error.code, 'upload_lost');
  } finally { await t.close(); }
});

test('parts with lost multipart -> 409 upload_lost', { skip }, async () => {
  const { t, f, a, body } = await setup();
  try {
    const { video } = await (await t.call('POST', '/api/videos', a.tok, body())).json();
    f.st.gone = true;
    const r = await t.call('GET', `/api/videos/${video.id}/parts`, a.tok);
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error.code, 'upload_lost');
  } finally { await t.close(); }
});

test('restart returns all part urls with new uploadId and updates sizeBytes', { skip }, async () => {
  const { t, f, a, body } = await setup();
  try {
    const { video } = await (await t.call('POST', '/api/videos', a.tok, body())).json();
    parts3(f);
    const before = t.videos.get(video.id);
    const r = await t.call('POST', `/api/videos/${video.id}/restart`, a.tok, { sizeBytes: 9 * MiB, durationS: 7.5 });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.uploadId, 'UP-2');
    assert.equal(j.partSize, 8388608);
    assert.deepEqual(j.parts.map((p) => p.partNumber), [1, 2]);
    assert.equal(new URL(j.parts[0].url).searchParams.get('uploadId'), 'UP-2');
    assert.equal(j.video.sizeBytes, 9 * MiB);
    assert.equal(j.video.durationS, 7.5);
    assert.equal(j.video.status, 'uploading');
    assert.equal('r2Key' in j.video, false);
    const row = t.videos.get(video.id);
    assert.equal(row.r2UploadId, 'UP-2');
    assert.equal(row.sizeBytes, 9 * MiB);
    assert.equal(row.r2Key, before.r2Key);
    assert.ok(f.st.calls.some((c) => c.startsWith('DELETE ') && c.endsWith('uploadId=UP-1')));
  } finally { await t.close(); }
});

test('restart on ready video -> 409 not_uploading', { skip }, async () => {
  const { t, a, body } = await setup();
  try {
    const { video } = await (await t.call('POST', '/api/videos', a.tok, body())).json();
    t.videos.setStatus(video.id, 'uploading', 'ready', { r2UploadId: null });
    const r = await t.call('POST', `/api/videos/${video.id}/restart`, a.tok, { sizeBytes: MiB, durationS: 1 });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error.code, 'not_uploading');
  } finally { await t.close(); }
});

test('restart by non-uploader -> 404', { skip }, async () => {
  const { t, a, b, out, body } = await setup();
  try {
    const { video } = await (await t.call('POST', '/api/videos', a.tok, body())).json();
    for (const who of [b, out]) {
      assert.equal((await t.call('POST', `/api/videos/${video.id}/restart`, who.tok, { sizeBytes: MiB, durationS: 1 })).status, 404);
    }
    assert.equal(t.videos.get(video.id).r2UploadId, 'UP-1');
  } finally { await t.close(); }
});

test('restart validates the body and r2 config; abort failure -> 502 with row unchanged', { skip }, async () => {
  const { t, f, a, body } = await setup();
  try {
    const { video } = await (await t.call('POST', '/api/videos', a.tok, body())).json();
    for (const bad of [{ sizeBytes: 0, durationS: 1 }, { sizeBytes: 1.5, durationS: 1 }, { sizeBytes: MiB, durationS: -1 },
      { sizeBytes: MiB }, { sizeBytes: 8 * MiB * 10_001, durationS: 1 }]) {
      assert.equal((await t.call('POST', `/api/videos/${video.id}/restart`, a.tok, bad)).status, 422, JSON.stringify(bad));
    }
    f.st.abortFail = true;
    assert.equal((await t.call('POST', `/api/videos/${video.id}/restart`, a.tok, { sizeBytes: MiB, durationS: 1 })).status, 502);
    const row = t.videos.get(video.id);
    assert.equal(row.r2UploadId, 'UP-1');
    assert.equal(row.sizeBytes, 20 * MiB);
  } finally { await t.close(); }
});

test('restart with r2 unconfigured -> 503', { skip }, async () => {
  const { t, a, org, body } = await setup({ r2cfg: null });
  try {
    const v = t.videos.create({
      id: 'v-x', orgId: org.id, practiceDate: '2026-10-26', uploaderUserId: a.user.id, originalName: 'x.MOV', recordedAt: T0,
      durationS: 1, sizeBytes: MiB, storage: 'r2', r2Key: 'videos/x.mp4', r2UploadId: 'UP-1', status: 'uploading', createdAt: T0,
    });
    const r = await t.call('POST', `/api/videos/${v.id}/restart`, a.tok, { sizeBytes: MiB, durationS: 1 });
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error.code, 'video_storage_unavailable');
  } finally { await t.close(); }
});

test('after restart, complete checks parts against the NEW sizeBytes', { skip }, async () => {
  const { t, f, a, body } = await setup();
  try {
    const { video } = await (await t.call('POST', '/api/videos', a.tok, body())).json();
    await t.call('POST', `/api/videos/${video.id}/restart`, a.tok, { sizeBytes: 9 * MiB, durationS: 3 });
    // 旧サイズ(3 パート)のまま全部載っている → 新サイズ(2 パート)とは合わない
    parts3(f);
    let r = await t.call('POST', `/api/videos/${video.id}/complete`, a.tok);
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error.code, 'upload_incomplete');
    // 新サイズどおり(8 MiB + 1 MiB)
    f.st.parts.clear(); f.st.parts.set(1, 'x1'); f.st.parts.set(2, 'x2'); f.st.sizes.set(1, 8 * MiB); f.st.sizes.set(2, MiB);
    r = await t.call('POST', `/api/videos/${video.id}/complete`, a.tok);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).video.status, 'ready');
  } finally { await t.close(); }
});

test('restart after upload_lost returns all parts', { skip }, async () => {
  const { t, f, a, body } = await setup();
  try {
    const { video } = await (await t.call('POST', '/api/videos', a.tok, body())).json();
    f.st.gone = true;
    assert.equal((await t.call('GET', `/api/videos/${video.id}/parts`, a.tok)).status, 409);
    const r = await t.call('POST', `/api/videos/${video.id}/restart`, a.tok, { sizeBytes: 20 * MiB, durationS: 12.5 });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.deepEqual(j.parts.map((p) => p.partNumber), [1, 2, 3]);
    assert.equal(t.videos.get(video.id).r2UploadId, 'UP-2');
  } finally { await t.close(); }
});

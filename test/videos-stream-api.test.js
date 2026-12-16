// test/videos-stream-api.test.js — 動画の再生 URL・Drive 中継・ずれの修正(S6.3)。fetch は偽物。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, T0, clock } from './helpers/apiHarness.js';

const R2 = { accountId: 'acc', bucket: 'bkt', accessKeyId: 'AK', secretAccessKey: 'SK' };
let n = 0;
const BYTES = Buffer.from(Array.from({ length: 300 }, (_, i) => i % 256));

// Drive もどき: トークンと alt=media(Range 対応)だけ。
const fakeDrive = () => {
  const st = { ranges: [] };
  const fetch = async (url, init = {}) => {
    if (new URL(url).host === 'oauth2.googleapis.com') return new Response(JSON.stringify({ access_token: 'T', expires_in: 3600 }));
    assert.equal(init.headers.authorization, 'Bearer T');
    assert.match(url, /\/drive\/v3\/files\/FILE1\?alt=media$/);
    const r = init.headers.range;
    st.ranges.push(r ?? null);
    if (r) {
      const [s, e] = r.replace('bytes=', '').split('-').map(Number);
      return new Response(BYTES.subarray(s, e + 1), {
        status: 206, headers: { 'content-type': 'video/mp4', 'content-length': String(e - s + 1), 'content-range': `bytes ${s}-${e}/300`, 'accept-ranges': 'bytes' },
      });
    }
    return new Response(BYTES, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '300', 'accept-ranges': 'bytes' } });
  };
  return { st, fetch };
};

const setup = async ({ drive = true } = {}) => {
  const d = fakeDrive();
  const t = await startApi({
    r2: { ...R2, fetch: async () => new Response('', { status: 500 }) },
    drive: drive ? { clientId: 'c', clientSecret: 's', refreshToken: 'r', fetch: d.fetch } : null,
  });
  const a = t.mkUser(); const b = t.mkUser(); const out = t.mkUser();
  const org = t.mkOrg(a, b);
  const mk = (over = {}) => t.videos.create({
    id: `v-${Math.random().toString(36).slice(2)}`, orgId: org.id, practiceDate: '2026-10-26', uploaderUserId: a.user.id,
    originalName: `IMG_${++n}.MOV`, recordedAt: T0, durationS: 10, sizeBytes: 300, storage: 'r2', r2Key: 'videos/k', status: 'ready', createdAt: clock, ...over,
  });
  return { t, d, a, b, out, org, mk };
};

test('stream returns presigned GET for ready', { skip }, async () => {
  const { t, b, mk } = await setup();
  try {
    for (const status of ['ready', 'archiving']) {
      const v = mk({ status });
      const r = await t.call('GET', `/api/videos/${v.id}/stream`, b.tok);
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.match(j.url, /^https:\/\/acc\.r2\.cloudflarestorage\.com\/bkt\/videos\/k\?.*X-Amz-Signature=/);
      assert.match(j.url, /X-Amz-Expires=7200/);
      assert.equal(j.expiresAt, clock + 7200 * 1000);
    }
  } finally { await t.close(); }
});

test('stream returns proxy path for archived; 409 otherwise; 404 for non-member', { skip }, async () => {
  const { t, a, out, mk } = await setup();
  try {
    const v = mk({ status: 'archived', storage: 'drive', r2Key: null, driveFileId: 'FILE1' });
    const r = await t.call('GET', `/api/videos/${v.id}/stream`, a.tok);
    assert.deepEqual(await r.json(), { url: `/api/videos/${v.id}/media`, expiresAt: null });
    assert.equal((await t.call('GET', `/api/videos/${v.id}/stream`, out.tok)).status, 404);
    assert.equal((await t.call('GET', `/api/videos/${v.id}/stream`, null)).status, 401);
    for (const status of ['uploading', 'failed']) {
      assert.equal((await t.call('GET', `/api/videos/${mk({ status, r2UploadId: 'u' }).id}/stream`, a.tok)).status, 409);
    }
  } finally { await t.close(); }
});

test('media passes Range bytes=100-199 and returns 206 with Content-Range', { skip }, async () => {
  const { t, d, b, mk } = await setup();
  try {
    const v = mk({ status: 'archived', storage: 'drive', r2Key: null, driveFileId: 'FILE1' });
    const r = await t.call('GET', `/api/videos/${v.id}/media`, b.tok, undefined, { range: 'bytes=100-199' });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), 'bytes 100-199/300');
    assert.equal(r.headers.get('content-length'), '100');
    assert.equal(r.headers.get('content-type'), 'video/mp4');
    assert.equal(r.headers.get('accept-ranges'), 'bytes');
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), BYTES.subarray(100, 200));
    assert.deepEqual(d.st.ranges, ['bytes=100-199']);
  } finally { await t.close(); }
});

test('media without Range returns 200', { skip }, async () => {
  const { t, d, a, mk } = await setup();
  try {
    const v = mk({ status: 'archived', storage: 'drive', r2Key: null, driveFileId: 'FILE1' });
    const r = await t.call('GET', `/api/videos/${v.id}/media`, a.tok);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-length'), '300');
    assert.equal((await r.arrayBuffer()).byteLength, 300);
    assert.deepEqual(d.st.ranges, [null]);
  } finally { await t.close(); }
});

test('media for non-member 404; drive unconfigured 503; not archived 409', { skip }, async () => {
  const { t, out, a, mk } = await setup();
  const s2 = await setup({ drive: false });
  try {
    const v = mk({ status: 'archived', storage: 'drive', r2Key: null, driveFileId: 'FILE1' });
    assert.equal((await t.call('GET', `/api/videos/${v.id}/media`, out.tok)).status, 404);
    assert.equal((await t.call('GET', `/api/videos/${mk().id}/media`, a.tok)).status, 409);
    const v2 = s2.mk({ status: 'archived', storage: 'drive', r2Key: null, driveFileId: 'FILE1' });
    const r = await s2.t.call('GET', `/api/videos/${v2.id}/media`, s2.a.tok);
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error.code, 'video_storage_unavailable');
  } finally { await t.close(); await s2.t.close(); }
});

test('PATCH offset updates for any member; rejects 600001; non-member 404', { skip }, async () => {
  const { t, a, b, out, mk } = await setup();
  try {
    const v = mk();
    assert.equal((await t.call('PATCH', `/api/videos/${v.id}`, a.tok, { offsetMs: 600001 })).status, 422);
    assert.equal((await t.call('PATCH', `/api/videos/${v.id}`, a.tok, { offsetMs: 1.5 })).status, 422);
    assert.equal((await t.call('PATCH', `/api/videos/${v.id}`, a.tok, { offsetMs: '5' })).status, 422);
    assert.equal((await t.call('PATCH', `/api/videos/${v.id}`, out.tok, { offsetMs: 5 })).status, 404);
    const r = await t.call('PATCH', `/api/videos/${v.id}`, b.tok, { offsetMs: -600000 });
    assert.equal(r.status, 200);
    const { video } = await r.json();
    assert.equal(video.offsetMs, -600000);
    assert.equal('r2Key' in video, false);
    assert.equal(t.videos.get(v.id).offsetMs, -600000);
  } finally { await t.close(); }
});

test('client abort while Drive is pending aborts the signal and cancels the upstream body', { skip }, async () => {
  let release; const gate = new Promise((r) => { release = r; });
  let signal = null; let cancelled = false; let started; const hit = new Promise((r) => { started = r; });
  const driveFetch = async (url, init = {}) => {
    if (new URL(url).host === 'oauth2.googleapis.com') return new Response(JSON.stringify({ access_token: 'T', expires_in: 3600 }));
    signal = init.signal; started();
    await gate; // Drive の最初のバイトが遅い
    const body = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(10)); }, cancel() { cancelled = true; } });
    return new Response(body, { status: 200, headers: { 'content-length': '999' } });
  };
  const t = await startApi({ r2: null, drive: { clientId: 'c', clientSecret: 's', refreshToken: 'r', fetch: driveFetch } });
  try {
    const a = t.mkUser(); const org = t.mkOrg(a);
    const v = t.videos.create({
      id: 'va', orgId: org.id, practiceDate: '2026-10-26', uploaderUserId: a.user.id, originalName: 'A.MOV', recordedAt: T0, durationS: 1,
      sizeBytes: 300, storage: 'drive', driveFileId: 'FILE1', status: 'archived', createdAt: clock,
    });
    const ac = new AbortController();
    const p = fetch(`${t.base}/api/videos/${v.id}/media`, { headers: { authorization: `Bearer ${a.tok}` }, signal: ac.signal }).catch(() => {});
    await hit;
    ac.abort(); await p;
    for (let i = 0; i < 50 && !signal.aborted; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(signal.aborted, true);
    release();
    for (let i = 0; i < 50 && !cancelled; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(cancelled, true);
  } finally { release(); await t.close(); }
});

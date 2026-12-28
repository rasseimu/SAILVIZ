// test/drive-client.test.js — Drive クライアント(S6.3)。fetch は偽物。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDriveClient } from '../server/storage/driveClient.js';

const cfg = { clientId: 'cid', clientSecret: 'sec', refreshToken: 'rt' };
const json = (o, init) => new Response(JSON.stringify(o), { status: 200, ...init });

test('token cached and refreshed after expiry', async () => {
  let t = 0; let n = 0;
  const fetch = async (url, init) => {
    assert.equal(url, 'https://oauth2.googleapis.com/token');
    assert.match(init.body, /grant_type=refresh_token/);
    n += 1;
    return json({ access_token: `tok${n}`, expires_in: 3600 });
  };
  const d = createDriveClient({ ...cfg, fetch, now: () => t });
  assert.equal(await d.accessToken(), 'tok1');
  t = 3_539_000; // 失効の 61 秒前
  assert.equal(await d.accessToken(), 'tok1');
  t = 3_541_000; // 失効の 59 秒前
  assert.equal(await d.accessToken(), 'tok2');
  assert.equal(n, 2);
});

test('ensureFolder は無いときだけ作る', async () => {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.host === 'oauth2.googleapis.com') return json({ access_token: 'T', expires_in: 3600 });
    assert.equal(init.headers.authorization, 'Bearer T');
    if (init.method === 'POST') {
      const b = JSON.parse(init.body);
      calls.push(`create ${b.name} in ${b.parents[0]}`);
      assert.equal(b.mimeType, 'application/vnd.google-apps.folder');
      return json({ id: `id-${b.name}` });
    }
    const q = u.searchParams.get('q');
    calls.push(`list ${q}`);
    assert.match(q, /mimeType='application\/vnd\.google-apps\.folder' and trashed=false/);
    return json({ files: q.startsWith("name='2026練習' and 'ROOT'") ? [{ id: 'id-year' }] : [] });
  };
  const d = createDriveClient({ ...cfg, fetch });
  assert.equal(await d.ensureFolder('2026練習', 'ROOT'), 'id-year');
  assert.equal(await d.ensureFolder('12/20(日)', 'id-year'), 'id-12/20(日)');
  assert.deepEqual(calls.filter((c) => c.startsWith('create')), ['create 12/20(日) in id-year']);
});

test('resumable upload: session url, chunks 308 then 201, getRange passes Range', async () => {
  const seen = [];
  const fetch = async (url, init = {}) => {
    if (new URL(url).host === 'oauth2.googleapis.com') return json({ access_token: 'T', expires_in: 3600 });
    seen.push({ url, method: init.method, h: init.headers, body: init.body });
    if (url.includes('uploadType=resumable')) return new Response('', { status: 200, headers: { location: 'https://up.example.test/s1' } });
    if (url === 'https://up.example.test/s1') return init.headers['content-range'].startsWith('bytes 0-') ? new Response('', { status: 308 }) : json({ id: 'F1' }, { status: 201 });
    if (url.includes('alt=media')) return new Response('x', { status: 206 });
    return json({ size: '123' });
  };
  const d = createDriveClient({ ...cfg, fetch });
  const s = await d.startResumable({ name: 'a.mp4', parentId: 'P', size: 10, mimeType: 'video/mp4', videoId: 'v1', durationMs: 12500 });
  assert.equal(s, 'https://up.example.test/s1');
  assert.equal(seen[0].h['x-upload-content-length'], '10');
  assert.deepEqual(JSON.parse(seen[0].body).appProperties, { sailvizVideoId: 'v1', sailvizDurationMs: '12500' });
  assert.deepEqual(await d.putChunk(s, { start: 0, end: 4, total: 10, body: 'aaaaa' }), { done: false });
  assert.equal(seen[1].h['content-range'], 'bytes 0-4/10');
  assert.deepEqual(await d.putChunk(s, { start: 5, end: 9, total: 10, body: 'bbbbb' }), { done: true, fileId: 'F1' });
  assert.equal(await d.getSize('F1'), 123);
  assert.equal((await d.getRange('F1', 'bytes=100-199')).status, 206);
  assert.equal(seen.at(-1).h.range, 'bytes=100-199');
});

test('del: 204 ok, 404 ok, 500 throws; findByVideoId は動画の印で探す', async () => {
  const seen = [];
  let status = 204;
  const fetch = async (url, init = {}) => {
    if (new URL(url).host === 'oauth2.googleapis.com') return json({ access_token: 'T', expires_in: 3600 });
    seen.push({ url, method: init.method });
    if (init.method === 'DELETE') return new Response(null, { status });
    return json({ files: [{ id: 'A' }, { id: 'B' }] });
  };
  const d = createDriveClient({ ...cfg, fetch });
  await d.del('F/1');
  assert.equal(seen[0].method, 'DELETE'); assert.match(seen[0].url, /files\/F%2F1$/);
  status = 404; await d.del('F1');
  status = 500; await assert.rejects(() => d.del('F1'), /failed: 500/);
  assert.deepEqual(await d.findByVideoId("v'1"), ['A', 'B']);
  const q = new URL(seen.at(-1).url).searchParams.get('q');
  assert.equal(q, "appProperties has { key='sailvizVideoId' and value='v\\'1' } and trashed=false");
});

test('I2: del/findByVideoId/token pass the abort signal to fetch', async () => {
  const sigs = [];
  const fetch = async (url, init = {}) => {
    sigs.push(init.signal);
    if (new URL(url).host === 'oauth2.googleapis.com') return json({ access_token: 'T', expires_in: 3600 });
    return init.method === 'DELETE' ? new Response(null, { status: 204 }) : json({ files: [] });
  };
  const d = createDriveClient({ ...cfg, fetch });
  const signal = new AbortController().signal;
  await d.del('F', { signal });
  await d.findByVideoId('x', { signal });
  assert.ok(sigs.length >= 3 && sigs.every((x) => x === signal), 'token, delete and list all carry the signal');
});

test('listChildren はページをたどり、長さを印か Drive の値から読む。getFile は 404 で null', async () => {
  const fetch = async (url) => {
    const u = new URL(url);
    if (u.host === 'oauth2.googleapis.com') return json({ access_token: 'T', expires_in: 3600 });
    if (u.pathname.endsWith('/files/gone')) return new Response('', { status: 404 });
    if (u.pathname.endsWith('/files/F1')) return json({ size: '5', trashed: true });
    assert.equal(u.searchParams.get('q'), "'P' in parents and trashed=false");
    return u.searchParams.get('pageToken')
      ? json({ files: [{ id: 'b', name: 'b.mp4', mimeType: 'video/mp4', size: '7', createdTime: '2026-12-20T00:00:00Z', appProperties: { sailvizVideoId: 'v1', sailvizDurationMs: '900' } }] })
      : json({ nextPageToken: 'N', files: [{ id: 'a', name: 'a.MOV', mimeType: 'video/quicktime', size: '9', createdTime: '2026-12-20T00:00:00Z', videoMediaMetadata: { durationMillis: '1200' } }] });
  };
  const d = createDriveClient({ ...cfg, fetch });
  const at = Date.UTC(2026, 11, 20);
  assert.deepEqual(await d.listChildren('P'), [
    { id: 'a', name: 'a.MOV', mimeType: 'video/quicktime', size: 9, createdMs: at, videoId: null, durationMs: 1200 },
    { id: 'b', name: 'b.mp4', mimeType: 'video/mp4', size: 7, createdMs: at, videoId: 'v1', durationMs: 900 },
  ]);
  assert.equal(await d.getFile('gone'), null);
  assert.deepEqual(await d.getFile('F1'), { size: 5, trashed: true });
});

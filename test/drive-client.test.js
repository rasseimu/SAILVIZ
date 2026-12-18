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

test('ensureFolderPath creates missing levels only', async () => {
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
    return json({ files: q.startsWith("name='SailViz' and 'root'") ? [{ id: 'id-SailViz' }] : [] });
  };
  const d = createDriveClient({ ...cfg, fetch });
  assert.equal(await d.ensureFolderPath(['SailViz', 'org1', '2026-10-26']), 'id-2026-10-26');
  assert.deepEqual(calls.filter((c) => c.startsWith('create')), ['create org1 in id-SailViz', 'create 2026-10-26 in id-org1']);
});

test('resumable upload: session url, chunks 308 then 201, getRange passes Range', async () => {
  const seen = [];
  const fetch = async (url, init = {}) => {
    if (new URL(url).host === 'oauth2.googleapis.com') return json({ access_token: 'T', expires_in: 3600 });
    seen.push({ url, method: init.method, h: init.headers });
    if (url.includes('uploadType=resumable')) return new Response('', { status: 200, headers: { location: 'https://up.example.test/s1' } });
    if (url === 'https://up.example.test/s1') return init.headers['content-range'].startsWith('bytes 0-') ? new Response('', { status: 308 }) : json({ id: 'F1' }, { status: 201 });
    if (url.includes('alt=media')) return new Response('x', { status: 206 });
    return json({ size: '123' });
  };
  const d = createDriveClient({ ...cfg, fetch });
  const s = await d.startResumable({ name: 'a.mp4', parentId: 'P', size: 10, mimeType: 'video/mp4' });
  assert.equal(s, 'https://up.example.test/s1');
  assert.equal(seen[0].h['x-upload-content-length'], '10');
  assert.deepEqual(await d.putChunk(s, { start: 0, end: 4, total: 10, body: 'aaaaa' }), { done: false });
  assert.equal(seen[1].h['content-range'], 'bytes 0-4/10');
  assert.deepEqual(await d.putChunk(s, { start: 5, end: 9, total: 10, body: 'bbbbb' }), { done: true, fileId: 'F1' });
  assert.equal(await d.getSize('F1'), 123);
  assert.equal((await d.getRange('F1', 'bytes=100-199')).status, 206);
  assert.equal(seen.at(-1).h.range, 'bytes=100-199');
});

test('del: 204 ok, 404 ok, 500 throws; findByName lists non-trashed ids', async () => {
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
  assert.deepEqual(await d.findByName("v'1.mp4"), ['A', 'B']);
  const q = new URL(seen.at(-1).url).searchParams.get('q');
  assert.equal(q, "name='v\\'1.mp4' and trashed=false");
});

test('I2: del/findByName/token pass the abort signal to fetch', async () => {
  const sigs = [];
  const fetch = async (url, init = {}) => {
    sigs.push(init.signal);
    if (new URL(url).host === 'oauth2.googleapis.com') return json({ access_token: 'T', expires_in: 3600 });
    return init.method === 'DELETE' ? new Response(null, { status: 204 }) : json({ files: [] });
  };
  const d = createDriveClient({ ...cfg, fetch });
  const signal = new AbortController().signal;
  await d.del('F', { signal });
  await d.findByName('x', { signal });
  assert.ok(sigs.length >= 3 && sigs.every((x) => x === signal), 'token, delete and list all carry the signal');
});

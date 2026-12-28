// test/body-limit.test.js
// 旧 API の本文の上限(routes/http.js readBody)。超えたら 413 が実際の HTTP でクライアントに届く。合成データのみ。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createApi } from '../server/api.js';
import { readBody, MAX_BODY_BYTES } from '../server/routes/http.js';

const TOKEN = 'dummy-write';
const MB = 1024 * 1024;
let server, port, dataDir;

before(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'sailviz-bodylimit-'));
  const api = createApi({ dataDir, token: TOKEN, viewUser: 'dummy-user', viewPassword: 'dummy-pass' });
  server = createServer(async (req, res) => { if (await api(req, res)) return; res.writeHead(404).end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await rm(dataDir, { recursive: true, force: true });
});

// size バイトを送り { status, connection, json } を返す。chunked なら Content-Length を付けない。
// 応答の前に接続が切れたら失敗する。応答のあとの書き込みの失敗は無視する。
function send(method, path, size, { chunked = false, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, method, path,
      headers: { ...headers, ...(chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': size }) },
    });
    let answered = false;
    req.on('response', (res) => {
      answered = true;
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection, json: JSON.parse(Buffer.concat(chunks)) }));
      res.on('error', reject);
    });
    req.on('error', (e) => { if (!answered) reject(e); });
    const piece = Buffer.alloc(64 * 1024, ' ');
    let sent = 0;
    const pump = () => {
      while (sent < size) {
        const n = Math.min(piece.length, size - sent);
        sent += n;
        if (!req.write(piece.subarray(0, n))) { req.once('drain', pump); return; }
      }
      req.end();
    };
    pump();
  });
}
const tooLarge = { status: 413, connection: 'close', json: { error: 'too large' } };

for (const chunked of [false, true]) {
  const how = chunked ? 'chunked' : 'Content-Length あり';
  test(`login・unlock は 64KB を超えると 413(${how})`, async () => {
    for (const path of ['/api/login', '/api/unlock']) {
      assert.deepEqual(await send('POST', path, 64 * 1024 + 1, { chunked }), tooLarge, path);
      assert.deepEqual(await send('POST', path, 2 * MB, { chunked }), tooLarge, path);
    }
  });

  test(`ほかの旧 API は 32MB を超えると 413(${how})`, async () => {
    const headers = { authorization: `Bearer ${TOKEN}` };
    assert.equal(MAX_BODY_BYTES, 32 * MB);
    assert.deepEqual(await send('PUT', '/api/overlays/roadmap', MAX_BODY_BYTES + 1, { chunked, headers }), tooLarge);
  });
}

test('上限までの本文は読む(練習の保存の大きさは通る)', async () => {
  // 64KB ちょうどの本文は上限内(JSON ではないので 400)。
  assert.equal((await send('POST', '/api/login', 64 * 1024)).status, 400);
  const body = JSON.stringify({ r1: { note: 'x'.repeat(11 * MB) } });
  const r = await fetch(`http://127.0.0.1:${port}/api/overlays/roadmap`, {
    method: 'PUT', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body,
  });
  assert.equal(r.status, 200);
});

test('readBody: 申告が無くても、小さくても、読みながら数える。超えても req は破棄しない', async () => {
  const make = (text, headers = {}) => Object.assign(Readable.from([Buffer.from(text)]), { headers });
  assert.deepEqual(await readBody(make('{"a":1}'), 7), { a: 1 });
  assert.equal(await readBody(Object.assign(Readable.from([]), { headers: {} }), 7), null);
  for (const headers of [{}, { 'content-length': '1' }, { 'content-length': '100' }]) {
    const req = make('{"a":12}', headers);
    await assert.rejects(readBody(req, 7), { code: 'too_large' });
    assert.equal(req.destroyed, false);
  }
});

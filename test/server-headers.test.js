// server/index.js を実際に起動して、すべての応答に付けるヘッダーを確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const CSP = "script-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'";

// PORT=0 は既定ポートになるので、空きポートを先に調べる。
async function freePort() {
  const s = createServer();
  s.listen(0);
  await once(s, 'listening');
  const { port } = s.address();
  s.close();
  await once(s, 'close');
  return port;
}

test('server/index.js: 画面・API・404 のどの応答にもセキュリティのヘッダーが付く', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'sailviz-headers-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), DATA_DIR: dataDir, STORAGE: 'file', NODE_ENV: 'test', GEMINI_API_KEY: '',
      SAILVIZ_VIEW_USER: 'dummy-user', SAILVIZ_VIEW_PASSWORD: 'dummy-pass', SAILVIZ_WRITE_TOKEN: 'dummy-write',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill();
    await exited;
    await rm(dataDir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    let out = '';
    const onData = (chunk) => { out += chunk; if (out.includes('SailViz on')) resolve(); };
    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.on('exit', (c) => reject(new Error(`server exited ${c}: ${out}`)));
  });

  for (const [path, status] of [['/', 200], ['/account', 200], ['/api/health', 200], ['/no-such-page', 404], ['/api/no-such', 404]]) {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      headers: path.startsWith('/api/') ? { authorization: 'Bearer dummy-write' } : {},
    });
    await r.arrayBuffer();
    assert.equal(r.status, status, path);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', path);
    assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN', path);
    assert.equal(r.headers.get('content-security-policy'), CSP, path);
  }
});

// script-src 'self' で動かなくなる書き方を HTML に入れない。
test('HTML にインラインの script・on 属性・javascript: が無い', async () => {
  const files = (await readdir(ROOT)).filter((f) => f.endsWith('.html'));
  assert.ok(files.includes('index.html') && files.includes('account.html'));
  for (const f of files) {
    const html = (await readFile(join(ROOT, f), 'utf8')).replace(/<!--[\s\S]*?-->/g, '');
    for (const tag of html.match(/<script\b[^>]*>/gi) || []) assert.match(tag, /\ssrc=/, `${f}: ${tag}`);
    assert.doesNotMatch(html, /<[a-z][^>]*\son[a-z]+\s*=/i, f);
    assert.doesNotMatch(html, /javascript:/i, f);
  }
});

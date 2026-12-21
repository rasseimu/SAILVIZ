// test/share-page.test.js — 共有リンクの Web ページ /s/:token(016)。アプリで開く案内だけの静的なページ。token が有効かどうかは出さない。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { serveStatic, sharePageFor } from '../server/static.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function fakeRes() {
  return {
    status: 0, headers: {}, body: '',
    writeHead(code, h) { this.status = code; this.headers = h || {}; return this; },
    end(chunk) { if (chunk !== undefined) this.body = chunk; return this; },
  };
}

test('sharePageFor: /s/<token>(末尾のスラッシュは可)だけ share.html。token の中身は見ない', () => {
  assert.equal(sharePageFor('/s/Xk3f9a2'), '/share.html');
  assert.equal(sharePageFor('/s/Xk3f9a2/'), '/share.html');
  assert.equal(sharePageFor('/s/%E0%A4%A'), '/share.html'); // 壊れた % でも同じページ(例外にしない)
  assert.equal(sharePageFor('/s/'), null);
  assert.equal(sharePageFor('/s'), null);
  assert.equal(sharePageFor('/s/a/b'), null);
  assert.equal(sharePageFor('/share.html'), null);
  assert.equal(sharePageFor('/sx/abc'), null);
});

test('serveStatic: /s/<token> は、どんな token でも同じ静的ページを no-store・no-referrer で返す(token が有効かは出さない)', async () => {
  const bodies = new Set();
  const headerSets = new Set();
  for (const url of ['/s/Xk3f9a2', '/s/' + 'a'.repeat(32), '/s/not-a-token/', '/s/%E0%A4%A', '/s/..%2F..%2Fserver%2Findex.js', '/s/x?token=y']) {
    const res = fakeRes();
    await serveStatic({ url }, res, ROOT);
    assert.equal(res.status, 200, url);
    assert.equal(res.headers['cache-control'], 'no-store', url);
    assert.equal(res.headers['referrer-policy'], 'no-referrer', url);
    assert.match(res.headers['content-type'], /^text\/html; charset=utf-8$/, url);
    assert.equal(res.headers['x-robots-tag'], 'noindex', url);
    bodies.add(res.body.toString());
    headerSets.add(JSON.stringify(res.headers));
  }
  assert.equal(bodies.size, 1);
  assert.equal(headerSets.size, 1);
});

test('share.html: 日本語の短い案内だけ。token・練習日の情報・スクリプト・外部の読み込みを含まない', async () => {
  const html = await readFile(`${ROOT}share.html`, 'utf8');
  assert.match(html, /<html lang="ja">/);
  assert.match(html, /<meta name="referrer" content="no-referrer"/);
  assert.match(html, /<meta name="robots" content="noindex/);
  assert.match(html, /SailViz Field/);
  assert.ok(!/<script/i.test(html));
  assert.ok(!/https?:\/\//.test(html));
  assert.ok(html.length < 3000);
});

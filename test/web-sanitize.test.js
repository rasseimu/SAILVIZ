// CSV・サーバから来る値を HTML にする前の無害化。
import test from 'node:test';
import assert from 'node:assert/strict';
import { trackRowHtml, markRowHtml } from '../src/sidebarrows.js';
import { safeRefLink } from '../src/progress.js';

test('trackRowHtml: 艇名はタグにならず、文字として出る', () => {
  const html = trackRowHtml({ name: '<b x="1">\'&</b>', color: '#1f77b4', visible: true }, 2);
  assert.ok(html.includes('&lt;b x=&quot;1&quot;&gt;&#39;&amp;&lt;/b&gt;'));
  assert.ok(!html.includes('<b '));
  assert.ok(html.includes('background:#1f77b4'));
  assert.ok(html.includes('checked'));
  assert.ok(html.includes('data-del="2"'));
  assert.ok(!trackRowHtml({ color: '#fff', visible: false }, 0).includes('undefined'));
});

test('trackRowHtml / markRowHtml: 色は # の 16 進だけを使う', () => {
  for (const color of ['#fff', '#1f77b4', '#1F77B4cc']) {
    assert.ok(trackRowHtml({ name: 'a', color }, 0).includes(`background:${color}"`), color);
    assert.ok(markRowHtml({ color, shape: 'circle' }, 0).includes(`color:${color}"`), color);
  }
  for (const color of ['red', '#12', '#123456789', '#fff;background:url(x)', '#fff"><b>', undefined, null, 1, ['#fff']]) {
    const t = trackRowHtml({ name: 'a', color }, 0);
    const m = markRowHtml({ color, shape: 'triangle' }, 1);
    assert.ok(t.includes('background:#888"'), String(color));
    assert.ok(m.includes('color:#888"'), String(color));
    assert.ok(!t.includes('<b>') && !m.includes('<b>'));
  }
});

test('safeRefLink: 参考文献のリンクは http(s) だけ', () => {
  assert.equal(safeRefLink('https://example.test/a'), 'https://example.test/a');
  assert.equal(safeRefLink('HTTP://example.test/'), 'HTTP://example.test/');
  for (const v of ['javascript:void(0)', 'data:text/html,x', ' https://example.test/', '/relative', '', undefined, null, 5]) {
    assert.equal(safeRefLink(v), null, String(v));
  }
});

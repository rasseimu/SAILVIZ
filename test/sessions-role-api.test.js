// test/sessions-role-api.test.js — セッションの role(sailing | safety)。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip } from './helpers/apiHarness.js';

const body = (over = {}) => ({ id: 'sess_role_0001', kind: 'practice', boatNo: '', crew: [], startedMs: 1_000_000, ...over });

test('safety は boatNo 空・crew 空で登録でき、公開範囲は org', { skip }, async () => {
  const t = await startApi();
  try {
    const me = t.mkUser(); t.mkOrg(me);
    const r = await t.call('POST', '/api/sessions', me.tok, body({ role: 'safety' }));
    assert.equal(r.status, 200);
    const { session } = await r.json();
    assert.equal(session.role, 'safety');
    assert.equal(session.visibility, 'org');
    assert.equal(session.boatNo, '');
    assert.deepEqual(session.crew, []);
  } finally { await t.close(); }
});

test('role なし(sailing)で boatNo 空は 422 boatNo。既定の role は sailing', { skip }, async () => {
  const t = await startApi();
  try {
    const me = t.mkUser();
    const r = await t.call('POST', '/api/sessions', me.tok, body());
    assert.equal(r.status, 422);
    assert.match((await r.json()).error.message, /boatNo/);
    const ok = await t.call('POST', '/api/sessions', me.tok, body({ boatNo: '4321', crew: [{ name: '甲' }] }));
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).session.role, 'sailing');
  } finally { await t.close(); }
});

test("role:'x' は 422 role", { skip }, async () => {
  const t = await startApi();
  try {
    const me = t.mkUser();
    const r = await t.call('POST', '/api/sessions', me.tok, body({ role: 'x', boatNo: '1', crew: [{ name: '甲' }] }));
    assert.equal(r.status, 422);
    assert.match((await r.json()).error.message, /role/);
  } finally { await t.close(); }
});

test('safety でも body の visibility は尊重され、PATCH で role を変えられる', { skip }, async () => {
  const t = await startApi();
  try {
    const me = t.mkUser();
    const r = await t.call('POST', '/api/sessions', me.tok, body({ role: 'safety', visibility: 'private' }));
    assert.equal((await r.json()).session.visibility, 'private');
    const p = await t.call('PATCH', '/api/sessions/sess_role_0001', me.tok, { role: 'sailing' });
    assert.equal(p.status, 200);
    assert.equal((await p.json()).session.role, 'sailing');
    const bad = await t.call('PATCH', '/api/sessions/sess_role_0001', me.tok, { role: 'x' });
    assert.equal(bad.status, 422);
  } finally { await t.close(); }
});

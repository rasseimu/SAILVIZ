// test/org-practice-api.test.js — 組織の練習日ごとの艇・動画・時間窓(S6.4)。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, T0 } from './helpers/apiHarness.js';

const DATE = '2026-10-26';
const url = (org, kind, date = DATE) => `/api/orgs/${org.id}/practice/${date}/${kind}`;
const vid = (org, up, over = {}) => ({
  id: 'vid_1', orgId: org.id, practiceDate: DATE, uploaderUserId: up.user.id, originalName: 'IMG_0001.MOV',
  recordedAt: T0 + 600_000, durationS: 120, sizeBytes: 1000, status: 'ready', ...over,
});
const setup = async () => {
  const t = await startApi();
  const a = t.mkUser(); const b = t.mkUser();
  const org = t.mkOrg(a, b);
  return { t, a, b, org, hd: { 'x-sailviz-org': org.id } };
};

test('practice-days scope=org lists active org days newest first', { skip }, async () => {
  const { t, a, org, hd } = await setup();
  try {
    await t.recordFull(a, { visibility: 'org' }, hd, T0);
    await t.recordFull(a, { visibility: 'org' }, hd, T0 + 86_400_000);
    const r = await t.call('GET', '/api/practice-days?scope=org', a.tok, undefined, hd);
    assert.equal(r.status, 200);
    const days = await r.json();
    assert.deepEqual(days.map((d) => d.date), ['2026-10-27', '2026-10-26']);
    assert.equal(days[0].orgId, org.id);
    assert.equal(days[0].sessionCount, 1);
    assert.equal((await t.call('GET', '/api/practice-days?scope=org')).status, 401);
  } finally { await t.close(); }
});

test('sessions hides a private session of another member', { skip }, async () => {
  const { t, a, b, org, hd } = await setup();
  try {
    const pub = await t.recordFull(a, { visibility: 'org', boatNo: '1111' }, hd);
    await t.recordFull(a, { visibility: 'private', boatNo: '2222' }, hd);
    const r = await t.call('GET', url(org, 'sessions'), b.tok, undefined, hd);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual(body.map((s) => s.boatNo), ['1111']);
    assert.deepEqual(Object.keys(body[0]).sort(), ['boatNo', 'crew', 'endedMs', 'id', 'role', 'startedMs', 'visibility']);
    assert.equal(body[0].id, pub.s.id);
    assert.equal(body[0].endedMs, T0 + 5000);
    // 本人には両方見える。
    assert.equal((await (await t.call('GET', url(org, 'sessions'), a.tok, undefined, hd)).json()).length, 2);
  } finally { await t.close(); }
});

test('videos sorted by recordedAt and endAt includes offset', { skip }, async () => {
  const { t, a, b, org, hd } = await setup();
  try {
    t.videos.create(vid(org, a, { id: 'v_late', originalName: 'b.MOV', recordedAt: T0 + 900_000 }));
    t.videos.create(vid(org, a, { id: 'v_early', recordedAt: T0 + 600_000, offsetMs: 2500, targetSessionId: 's1', targetConfidence: 'high', alsoInShot: ['s2'] }));
    t.videos.create(vid(org, a, { id: 'v_arch', originalName: 'c.MOV', recordedAt: T0 + 700_000, status: 'archiving' }));
    t.videos.create(vid(org, a, { id: 'v_fail', originalName: 'd.MOV', status: 'failed' }));
    t.videos.create(vid(org, a, { id: 'v_up', originalName: 'e.MOV', status: 'uploading' }));
    const r = await t.call('GET', url(org, 'videos'), b.tok, undefined, hd);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual(body.map((v) => v.id), ['v_early', 'v_arch', 'v_late']);
    assert.equal(body[0].endAt, T0 + 600_000 + 120_000 + 2500);
    assert.equal(body[1].status, 'ready');
    assert.deepEqual(body[0].alsoInShot, ['s2']);
  } finally { await t.close(); }
});

test('window spans earliest start to latest end across sailing and safety', { skip }, async () => {
  const { t, a, b, org, hd } = await setup();
  try {
    await t.recordFull(a, { visibility: 'private' }, hd, T0 + 10_000); // 非公開でも時間窓には入る
    await t.recordFull(b, { role: 'safety', boatNo: '', crew: [] }, hd, T0 + 60_000);
    const r = await t.call('GET', url(org, 'window'), a.tok, undefined, hd);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual(body, { startMs: T0 + 10_000, endMs: T0 + 65_000 });
  } finally { await t.close(); }
});

test('a race session and a non-finalized session are excluded from sessions and window', { skip }, async () => {
  const { t, a, b, org, hd } = await setup();
  try {
    const prac = await t.recordFull(a, { visibility: 'org', boatNo: '1111' }, hd, T0 + 60_000);
    // 同じ練習日に載った、より早いレースと、まだ受信中(finalize 前)の練習。
    const race = await t.recordFull(a, { visibility: 'org', boatNo: '2222' }, hd, T0);
    const open = await t.recordFull(b, { visibility: 'org', boatNo: '3333' }, hd, T0 - 30_000);
    t.db.prepare("UPDATE rec_sessions SET kind = 'race' WHERE id = ?").run(race.s.id);
    t.db.prepare("UPDATE rec_sessions SET status = 'receiving', ended_ms = ? WHERE id = ?").run(T0 + 999_000, open.s.id);
    const ss = await (await t.call('GET', url(org, 'sessions'), a.tok, undefined, hd)).json();
    assert.deepEqual(ss.map((s) => s.id), [prac.s.id]);
    const w = await (await t.call('GET', url(org, 'window'), a.tok, undefined, hd)).json();
    assert.deepEqual(w, { startMs: T0 + 60_000, endMs: T0 + 65_000 });
  } finally { await t.close(); }
});

test('window is nulls on a day without sessions', { skip }, async () => {
  const { t, a, org, hd } = await setup();
  try {
    const r = await t.call('GET', url(org, 'window', '2026-01-01'), a.tok, undefined, hd);
    assert.deepEqual(await r.json(), { startMs: null, endMs: null });
  } finally { await t.close(); }
});

test('non-member gets 404', { skip }, async () => {
  const { t, org } = await setup();
  try {
    const out = t.mkUser();
    for (const k of ['sessions', 'videos', 'window']) {
      assert.equal((await t.call('GET', url(org, k), out.tok)).status, 404);
    }
    assert.equal((await t.call('GET', url(org, 'window'))).status, 401);
  } finally { await t.close(); }
});

test('bad date 422', { skip }, async () => {
  const { t, a, org, hd } = await setup();
  try {
    for (const d of ['2026-1-1', 'abc', '20261026']) {
      assert.equal((await t.call('GET', url(org, 'sessions', d), a.tok, undefined, hd)).status, 422);
    }
  } finally { await t.close(); }
});

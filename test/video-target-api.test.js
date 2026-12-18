// test/video-target-api.test.js — 撮影対象の手動修正と、セッション更新での再判定(S6.7)。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, T0 } from './helpers/apiHarness.js';

const DATE = '2026-10-26';
const DAY = 86_400_000;
const vid = (org, up, over = {}) => ({
  id: 'vid_1', orgId: org.id, practiceDate: DATE, uploaderUserId: up.user.id, originalName: 'IMG_0001.MOV',
  recordedAt: T0 + 1000, durationS: 3, sizeBytes: 1000, status: 'ready', createdAt: 1, ...over,
});
const setup = async () => {
  const t = await startApi();
  const a = t.mkUser(); const b = t.mkUser();
  const org = t.mkOrg(a, b);
  return { t, a, b, org, hd: { 'x-sailviz-org': org.id } };
};

test('manual target survives a session PATCH that triggers retargetDay', { skip }, async () => {
  const { t, a, org, hd } = await setup();
  try {
    const { s } = await t.recordFull(a, { visibility: 'org' }, hd, T0);
    t.videos.create(vid(org, a, { id: 'vid_manual', targetSessionId: s.id, targetConfidence: 'high', targetSource: 'manual' }));
    t.videos.create(vid(org, a, { id: 'vid_auto', originalName: 'IMG_0002.MOV', targetSessionId: s.id, targetConfidence: 'high' }));
    const r = await t.call('PATCH', `/api/sessions/${s.id}`, a.tok, { boatNo: '9999' }, hd);
    assert.equal(r.status, 200);
    const manual = t.videos.get('vid_manual');
    assert.equal(manual.targetSessionId, s.id);
    assert.equal(manual.targetSource, 'manual');
    assert.equal(manual.targetConfidence, 'high');
    // 自動の動画は判定し直される(伴走艇の記録が無いので none)。
    const auto = t.videos.get('vid_auto');
    assert.equal(auto.targetSessionId, null);
    assert.equal(auto.targetConfidence, 'none');
    assert.equal(auto.targetSource, 'auto');
  } finally { await t.close(); }
});

test('target PATCH sets manual/high, null clears, and rejects a session from another date', { skip }, async () => {
  const { t, a, b, org, hd } = await setup();
  try {
    const d1 = await t.recordFull(a, { visibility: 'org' }, hd, T0);
    const d2 = await t.recordFull(a, { visibility: 'org' }, hd, T0 + DAY);
    t.videos.create(vid(org, a));
    const patch = (tok, body, id = 'vid_1') => t.call('PATCH', `/api/videos/${id}/target`, tok, body, hd);

    const bad = await patch(a.tok, { targetSessionId: d2.s.id });
    assert.equal(bad.status, 422);
    assert.equal(t.videos.get('vid_1').targetSessionId, null);

    const ok = await patch(b.tok, { targetSessionId: d1.s.id });
    assert.equal(ok.status, 200);
    const v = t.videos.get('vid_1');
    assert.deepEqual([v.targetSessionId, v.targetConfidence, v.targetSource, v.alsoInShot], [d1.s.id, 'high', 'manual', []]);

    const clr = await patch(a.tok, { targetSessionId: null });
    assert.equal(clr.status, 200);
    const c = t.videos.get('vid_1');
    assert.deepEqual([c.targetSessionId, c.targetConfidence, c.targetSource], [null, 'none', 'manual']);

    assert.equal((await patch(a.tok, { targetSessionId: 5 })).status, 422);
    assert.equal((await patch(a.tok, { targetSessionId: null }, 'nope')).status, 404);
    assert.equal((await t.call('PATCH', '/api/videos/vid_1/target', null, { targetSessionId: null })).status, 401);
    const outsider = t.mkUser();
    assert.equal((await t.call('PATCH', '/api/videos/vid_1/target', outsider.tok, { targetSessionId: null })).status, 404);
  } finally { await t.close(); }
});

test('deleting the target session retargets auto videos and leaves manual ones', { skip }, async () => {
  const { t, a, org, hd } = await setup();
  try {
    const { s } = await t.recordFull(a, { visibility: 'org' }, hd, T0);
    t.videos.create(vid(org, a, { id: 'vid_manual', targetSessionId: s.id, targetConfidence: 'high', targetSource: 'manual' }));
    t.videos.create(vid(org, a, { id: 'vid_auto', originalName: 'IMG_0002.MOV', targetSessionId: s.id, targetConfidence: 'high' }));
    const r = await t.call('DELETE', `/api/sessions/${s.id}`, a.tok, undefined, hd);
    assert.equal(r.status, 204);
    const auto = t.videos.get('vid_auto');
    assert.equal(auto.targetSessionId, null);
    assert.equal(auto.targetConfidence, 'none');
    const manual = t.videos.get('vid_manual');
    assert.equal(manual.targetSessionId, s.id);
    assert.equal(manual.targetSource, 'manual');
  } finally { await t.close(); }
});

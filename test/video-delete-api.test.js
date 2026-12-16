// test/video-delete-api.test.js — 動画の削除(S6.8)。R2/Drive は偽 fetch。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip } from './helpers/apiHarness.js';

const R2 = { accountId: 'acc', bucket: 'bkt', accessKeyId: 'AK', secretAccessKey: 'SK' };
const DR = { clientId: 'c', clientSecret: 's', refreshToken: 'r' };
const DAY = '2026-10-26';
const FAST = { N: 1024, r: 8, p: 3, keyLen: 32, saltLen: 16 };

// 偽 R2: DELETE の記録。fail なら 500。
const fakeR2 = () => {
  const st = { calls: [], fail: false };
  st.fetch = async (url, init = {}) => {
    const u = new URL(url);
    st.calls.push(`${init.method} ${u.pathname}${u.search}`);
    if (st.fail) return new Response('<Error><Code>InternalError</Code></Error>', { status: 500 });
    return new Response(null, { status: 204 });
  };
  return st;
};
// 偽 Drive: DELETE と名前検索の記録。
const fakeDrive = () => {
  const st = { calls: [], byName: [] };
  st.fetch = async (url, init = {}) => {
    if (new URL(url).host === 'oauth2.googleapis.com') return Response.json({ access_token: 'T', expires_in: 3600 });
    st.calls.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`);
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json({ files: st.byName.map((id) => ({ id })) });
  };
  return st;
};
const setup = async (opts = {}) => {
  const r2 = fakeR2(); const drive = fakeDrive();
  const h = await startApi({
    r2: opts.noR2 ? null : { ...R2, fetch: r2.fetch }, drive: opts.noDrive ? null : { ...DR, fetch: drive.fetch }, ...(opts.extra ?? {}),
  });
  const admin = h.mkUser(); const member = h.mkUser(); const other = h.mkUser();
  const org = h.mkOrg(admin, member);
  const org2 = h.mkOrg(other);
  return { h, r2, drive, admin, member, other, org, org2 };
};
let n = 0;
const add = (h, org, uploader, over = {}) => { n += 1; return h.videos.create({
  id: `v${n}`, orgId: org.id, practiceDate: DAY, uploaderUserId: uploader.user.id, originalName: `a${n}.mov`, recordedAt: 1000 + n,
  durationS: 10, sizeBytes: 100, storage: 'r2', r2Key: `videos/${org.id}/${DAY}/v${n}.mp4`, status: 'ready', createdAt: 0, ...over,
}); };
const settle = async (fn) => { for (let i = 0; i < 100; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 5)); } };
const list = async (h, org, tok) => (await (await h.call('GET', `/api/orgs/${org.id}/practice/${DAY}/videos`, tok)).json());

test('uploader deletes: 200, row gone, R2 key deleted, purge row cleared', { skip }, async () => {
  const { h, r2, member, admin, org } = await setup();
  try {
    const v = add(h, org, member);
    assert.equal((await h.call('DELETE', `/api/videos/${v.id}`, null)).status, 401);
    const r = await h.call('DELETE', `/api/videos/${v.id}`, member.tok);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true });
    assert.equal(h.videos.get(v.id), null);
    assert.deepEqual(await list(h, org, admin.tok), []);
    await settle(() => !h.videos.getPurge(v.id));
    assert.equal(h.videos.getPurge(v.id), null);
    assert.ok(r2.calls.includes(`DELETE /bkt/${v.r2Key}`), r2.calls.join('|'));
    assert.equal((await h.call('DELETE', `/api/videos/${v.id}`, member.tok)).status, 404, 'repeat');
  } finally { await h.close(); }
});

test('admin deletes another member video; plain member 403; admin of another org 404; leaver 404', { skip }, async () => {
  const { h, admin, member, other, org } = await setup();
  try {
    const third = h.mkUser(); h.accounts.linkMember({ orgId: org.id, userId: third.user.id, rosterId: null, now: 1 });
    const v = add(h, org, member);
    let r = await h.call('DELETE', `/api/videos/${v.id}`, third.tok);
    assert.equal(r.status, 403); assert.equal((await r.json()).error.code, 'forbidden');
    assert.ok(h.videos.get(v.id));
    assert.equal((await h.call('DELETE', `/api/videos/${v.id}`, other.tok)).status, 404);
    h.accounts.unlinkMember(org.id, member.user.id);
    assert.equal((await h.call('DELETE', `/api/videos/${v.id}`, member.tok)).status, 404);
    assert.equal((await h.call('DELETE', `/api/videos/${v.id}`, admin.tok)).status, 200);
    assert.equal((await h.call('DELETE', '/api/videos/nope', admin.tok)).status, 404);
  } finally { await h.close(); }
});

test('canDelete in the list: uploader, admin true; other member false; any status', { skip }, async () => {
  const { h, admin, member, org } = await setup();
  try {
    const third = h.mkUser(); h.accounts.linkMember({ orgId: org.id, userId: third.user.id, rosterId: null, now: 1 });
    const v = add(h, org, member);
    const can = async (tok) => (await list(h, org, tok))[0].canDelete;
    assert.equal(await can(member.tok), true);
    assert.equal(await can(admin.tok), true);
    assert.equal(await can(third.tok), false);
    h.videos.setStatus(v.id, 'ready', 'archived');
    assert.equal(await can(member.tok), true);
  } finally { await h.close(); }
});

test('uploading video: multipart aborted and key deleted', { skip }, async () => {
  const { h, r2, member, org } = await setup();
  try {
    const v = add(h, org, member, { status: 'uploading', r2UploadId: 'UP-1' });
    assert.equal((await h.call('DELETE', `/api/videos/${v.id}`, member.tok)).status, 200);
    await settle(() => !h.videos.getPurge(v.id));
    assert.ok(r2.calls.some((c) => c.startsWith('DELETE') && c.includes('uploadId=UP-1')), r2.calls.join('|'));
    assert.ok(r2.calls.includes(`DELETE /bkt/${v.r2Key}`));
    assert.equal(h.videos.getPurge(v.id), null);
  } finally { await h.close(); }
});

test('archived video: Drive file deleted (R2 already gone is not touched)', { skip }, async () => {
  const { h, r2, drive, member, org } = await setup();
  try {
    const v = add(h, org, member, { status: 'archived', storage: 'drive', driveFileId: 'DF1' });
    h.videos.setStatus(v.id, 'archived', 'archived', { r2DeletedAt: 5 });
    assert.equal((await h.call('DELETE', `/api/videos/${v.id}`, member.tok)).status, 200);
    await settle(() => !h.videos.getPurge(v.id));
    assert.ok(drive.calls.includes('DELETE /drive/v3/files/DF1'), drive.calls.join('|'));
    assert.deepEqual(r2.calls, []);
    assert.equal(h.videos.getPurge(v.id), null);
  } finally { await h.close(); }
});

test('R2 failure: 200, gone from the list, purge row kept, next nightly run clears it', { skip }, async () => {
  const prev = process.env.JOB_TOKEN; process.env.JOB_TOKEN = 'job-secret';
  const { h, r2, member, admin, org } = await setup();
  const err = console.error; console.error = () => {};
  try {
    const v = add(h, org, member);
    r2.fail = true;
    assert.equal((await h.call('DELETE', `/api/videos/${v.id}`, member.tok)).status, 200);
    await settle(() => r2.calls.length > 0); await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(await list(h, org, admin.tok), []);
    assert.ok(h.videos.getPurge(v.id), 'kept');
    const bad = (await (await h.call('POST', '/api/jobs/archive', 'job-secret')).text()).trim().split('\n').at(-1);
    assert.match(bad, /purged=0 purgeFailed=1 status=fail$/);
    assert.equal(bad.includes(v.id), false);
    r2.fail = false;
    const ok = (await (await h.call('POST', '/api/jobs/archive', 'job-secret')).text()).trim().split('\n').at(-1);
    assert.match(ok, /purged=1 purgeFailed=0 status=ok$/);
    assert.equal(h.videos.getPurge(v.id), null);
  } finally {
    console.error = err;
    if (prev === undefined) delete process.env.JOB_TOKEN; else process.env.JOB_TOKEN = prev;
    await h.close();
  }
});

test('Drive unconfigured: archived video delete returns 200 and keeps the purge row', { skip }, async () => {
  const { h, member, org } = await setup({ noDrive: true });
  try {
    const v = add(h, org, member, { status: 'archived', storage: 'drive', driveFileId: 'DF1' });
    assert.equal((await h.call('DELETE', `/api/videos/${v.id}`, member.tok)).status, 200);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.videos.getPurge(v.id).driveFileId, 'DF1');
  } finally { await h.close(); }
});

test('R2 and Drive both unconfigured: still 200 and queued', { skip }, async () => {
  const { h, member, org } = await setup({ noR2: true, noDrive: true });
  try {
    const v = add(h, org, member);
    assert.equal((await h.call('DELETE', `/api/videos/${v.id}`, member.tok)).status, 200);
    assert.ok(h.videos.getPurge(v.id));
  } finally { await h.close(); }
});

// ---- 退会 ----
test('account deletion: ready/archived stay with the uploader unlinked, uploading/failed removed; same name+time do not collide', { skip }, async () => {
  const { h, r2, member, other, org } = await setup({ extra: { authOptions: { now: () => 1_000_000, hashParams: FAST } } });
  try {
    const { hashPassword } = await import('../server/domain/password.js');
    const hp = async (pw) => hashPassword(pw, FAST);
    for (const u of [member, other]) h.accounts.updateUser(u.user.id, { passwordHash: await hp('pw-secret-1') });
    h.accounts.linkMember({ orgId: org.id, userId: other.user.id, rosterId: null, now: 1 });
    const same = { originalName: 'same.mov', recordedAt: 5000 };
    const a = add(h, org, member, { ...same });
    const b = add(h, org, other, { ...same });
    const up = add(h, org, member, { status: 'uploading', r2UploadId: 'UP-9' });
    const fl = add(h, org, member, { status: 'failed' });
    const ar = add(h, org, member, { status: 'archived', storage: 'drive', driveFileId: 'DF9' });
    for (const u of [member, other]) {
      const r = await h.call('DELETE', '/api/me', u.tok, { password: 'pw-secret-1' });
      assert.equal(r.status, 200, await r.text());
    }
    assert.equal(h.videos.get(a.id).uploaderUserId, `deleted-${a.id}`);
    assert.equal(h.videos.get(b.id).uploaderUserId, `deleted-${b.id}`);
    assert.equal(h.videos.get(ar.id).status, 'archived');
    assert.equal(h.videos.get(up.id), null); assert.equal(h.videos.get(fl.id), null);
    await settle(() => r2.calls.some((c) => c.includes('uploadId=UP-9')));
    assert.ok(r2.calls.some((c) => c.includes('uploadId=UP-9')));
    const reader = h.mkUser(); h.accounts.linkMember({ orgId: org.id, userId: reader.user.id, rosterId: null, now: 1 });
    assert.equal((await h.call('GET', `/api/videos/${ar.id}/stream`, reader.tok)).status, 200, 'archived still playable by the org');
    const rows = await list(h, org, reader.tok);
    assert.deepEqual(rows.map((x) => x.uploaderUserId).sort(), [`deleted-${a.id}`, `deleted-${b.id}`, `deleted-${ar.id}`].sort());
  } finally { await h.close(); }
});

test('account deletion rolls back entirely when it throws AFTER a video was detached', { skip }, async () => {
  const { hashPassword } = await import('../server/domain/password.js');
  let boom = false;
  const holder = {};
  const { h, member, org } = await setup({ extra: {
    authOptions: { now: () => 1_000_000, hashParams: FAST },
    videos: new Proxy({}, { get: (_t, k) => (k === 'releaseUploader' ? (...a) => { holder.v.releaseUploader(...a); if (boom) throw new Error('boom'); } : (...a) => holder.v[k](...a)) }),
  } });
  holder.v = h.videos;
  const err = console.error; console.error = () => {};
  try {
    h.accounts.updateUser(member.user.id, { passwordHash: await hashPassword('pw-secret-1', FAST) });
    const keep = add(h, org, member);
    const up = add(h, org, member, { status: 'uploading', r2UploadId: 'UP-3' });
    boom = true;
    const r = await h.call('DELETE', '/api/me', member.tok, { password: 'pw-secret-1' });
    assert.equal(r.status, 500);
    assert.equal(h.accounts.getUser(member.user.id).deleted_at ?? null, null, 'user not deleted');
    assert.equal(h.videos.get(keep.id).uploaderUserId, member.user.id, 'detach rolled back');
    assert.ok(h.videos.get(up.id), 'uploading row still there');
    assert.deepEqual(h.videos.listPurges(), [], 'no purge rows left');
    assert.equal(h.accounts.isMember(org.id, member.user.id), true);
  } finally { console.error = err; await h.close(); }
});

test('admin of another org who is a plain member here: 403 and canDelete false', { skip }, async () => {
  const { h, member, org, org2, other } = await setup();
  try {
    h.accounts.linkMember({ orgId: org.id, userId: other.user.id, rosterId: null, now: 1 }); // other = admin of org2, plain member of org
    assert.ok(h.accounts.isOrgAdmin(org2.id, other.user.id));
    const v = add(h, org, member);
    assert.equal((await h.call('DELETE', `/api/videos/${v.id}`, other.tok)).status, 403);
    assert.equal((await list(h, org, other.tok))[0].canDelete, false);
  } finally { await h.close(); }
});

// ---- race fixes (fix round 1) ----
// 動きを仕込める R2 もどき: on[<操作名>] が呼ばれたら中で何かして、fail[<操作名>] なら 500。
const rich = () => {
  const st = { calls: [], on: {}, fail: {}, n: 0, parts: [] };
  st.fetch = async (url, init = {}) => {
    const u = new URL(url); const m = init.method;
    st.calls.push(`${m} ${u.pathname}${u.search}`);
    const op = m === 'POST' && u.searchParams.has('uploads') ? 'create'
      : m === 'DELETE' && u.searchParams.has('uploadId') ? 'abort'
        : m === 'DELETE' ? 'del' : m === 'GET' && u.searchParams.has('uploadId') ? 'list'
          : m === 'POST' && u.searchParams.has('uploadId') ? 'complete' : m === 'HEAD' ? 'head' : 'other';
    await st.on[op]?.();
    if (st.fail[op]) return new Response('<Error><Code>InternalError</Code></Error>', { status: 500 });
    if (op === 'create') { st.n += 1; return new Response(`<InitiateMultipartUploadResult><UploadId>UP-N${st.n}</UploadId></InitiateMultipartUploadResult>`); }
    if (op === 'list') return new Response(`<ListPartsResult><IsTruncated>false</IsTruncated>${st.parts.map((p) => `<Part><PartNumber>${p.n}</PartNumber><ETag>"e"</ETag><Size>${p.size}</Size></Part>`).join('')}</ListPartsResult>`);
    if (op === 'complete') return new Response('<CompleteMultipartUploadResult><Key>k</Key></CompleteMultipartUploadResult>');
    if (op === 'head') return new Response(null, { status: 404 });
    return new Response(null, { status: 204 });
  };
  return st;
};
const setupRich = async () => {
  const r2 = rich();
  const h = await startApi({ r2: { ...R2, fetch: r2.fetch }, drive: null });
  const admin = h.mkUser(); const member = h.mkUser();
  const org = h.mkOrg(admin, member);
  return { h, r2, admin, member, org };
};

test('M1: delete racing /complete -> 404, and the object created after the purge is deleted too', { skip }, async () => {
  const { h, r2, member, org } = await setupRich();
  try {
    const v = add(h, org, member, { status: 'uploading', r2UploadId: 'UP-1', sizeBytes: 100 });
    r2.parts = [{ n: 1, size: 100 }];
    r2.on.complete = () => { h.videos.deleteWithPurge(v.id, 1); };
    const r = await h.call('POST', `/api/videos/${v.id}/complete`, member.tok, {});
    assert.equal(r.status, 404);
    await settle(() => r2.calls.filter((c) => c === `DELETE /bkt/${v.r2Key}`).length >= 1);
    assert.ok(r2.calls.includes(`DELETE /bkt/${v.r2Key}`), r2.calls.join('|'));
  } finally { await h.close(); }
});

test('M1: PATCH offset and PATCH target when the row vanished mid-request -> 404, not 500', { skip }, async () => {
  const holder = {};
  const { h, member, org } = await setup({ extra: {
    videos: new Proxy({}, { get: (_t, k) => (k === 'setOffset' || k === 'setTarget'
      ? (...a) => { holder.v.deleteWithPurge(a[0], 1); return holder.v[k](...a); } : (...a) => holder.v[k](...a)) }),
  } });
  holder.v = h.videos;
  const err = console.error; console.error = () => {};
  try {
    const v1 = add(h, org, member); const v2 = add(h, org, member);
    assert.equal((await h.call('PATCH', `/api/videos/${v1.id}`, member.tok, { offsetMs: 100 })).status, 404);
    assert.equal((await h.call('PATCH', `/api/videos/${v2.id}/target`, member.tok, { targetSessionId: null })).status, 404);
  } finally { console.error = err; await h.close(); }
});

test('M2: /restart losing the race with a delete while the abort fails queues a purge row for the new upload', { skip }, async () => {
  const { h, r2, member, org } = await setupRich();
  const err = console.error; console.error = () => {};
  try {
    const v = add(h, org, member, { status: 'uploading', r2UploadId: 'UP-OLD', sizeBytes: 100 });
    let creates = 0;
    r2.on.create = () => { creates += 1; h.videos.deleteWithPurge(v.id, 1); h.videos.removePurge(v.id); };
    let aborts = 0;
    r2.on.abort = () => { aborts += 1; if (aborts > 1) r2.fail.abort = true; };
    const r = await h.call('POST', `/api/videos/${v.id}/restart`, member.tok, { sizeBytes: 100, durationS: 10 });
    assert.equal(r.status, 404);
    assert.equal(creates, 1);
    const row = h.videos.getPurge(v.id);
    assert.ok(row, 'purge row queued');
    assert.equal(row.r2UploadId, 'UP-N1'); assert.equal(row.r2Key, v.r2Key);
  } finally { console.error = err; await h.close(); }
});

test('M3: POST /api/videos aborts the multipart and 404s when the user left the org during createMultipart', { skip }, async () => {
  const { h, r2, member, org } = await setupRich();
  try {
    r2.on.create = () => { h.accounts.unlinkMember(org.id, member.user.id); };
    const r = await h.call('POST', '/api/videos', member.tok, {
      orgId: org.id, practiceDate: DAY, originalName: 'x.mov', recordedAt: 5000, durationS: 5, sizeBytes: 100,
    });
    assert.equal(r.status, 404);
    assert.ok(r2.calls.some((c) => c.startsWith('DELETE') && c.includes('uploadId=UP-N1')), r2.calls.join('|'));
    assert.deepEqual(h.videos.listByDay(org.id, DAY), []);
  } finally { await h.close(); }
});

test('M5: re-detection keeps the existing filmed_from safety session for an unlinked uploader', { skip }, async () => {
  const { T0 } = await import('./helpers/apiHarness.js');
  const h = await startApi();
  try {
    const a = h.mkUser(); const b = h.mkUser(); const org = h.mkOrg(a, b);
    const hd = { 'x-sailviz-org': org.id };
    const sa = await h.recordFull(a, { visibility: 'org', role: 'safety', boatNo: '', crew: [] }, hd, T0);
    const sb = await h.recordFull(b, { visibility: 'org', role: 'safety', boatNo: '', crew: [] }, hd, T0 + 500);
    const v = h.videos.create({
      id: 'vm5', orgId: org.id, practiceDate: '2026-10-26', uploaderUserId: 'deleted-vm5', originalName: 'm.mov', recordedAt: T0 + 1000,
      durationS: 2, sizeBytes: 10, status: 'ready', createdAt: 1, filmedFromSessionId: sb.s.id, // 両方の記録が窓を覆う。印が無ければ先頭の sa になる
    });
    const r = await h.call('PATCH', `/api/videos/${v.id}`, a.tok, { offsetMs: 0 });
    assert.equal(r.status, 200, await r.text());
    assert.equal(h.videos.get(v.id).filmedFromSessionId, sb.s.id, `kept (not switched to ${sa.s.id})`);
  } finally { await h.close(); }
});

test('I2: a hanging Drive call in the purge phase does not stop the nightly archive; one progress line precedes it', { skip }, async () => {
  const prev = process.env.JOB_TOKEN; process.env.JOB_TOKEN = 'job-secret';
  const hang = (url, init = {}) => new Promise((_, rej) => init.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
  const h = await startApi({ r2: { ...R2, fetch: async () => new Response(null, { status: 204 }) }, drive: { ...DR, fetch: hang }, purgeTimeoutMs: 30 });
  const admin = h.mkUser(); const org = h.mkOrg(admin);
  const err = console.error; console.error = () => {};
  try {
    const v = add(h, org, admin, { status: 'archived', storage: 'drive', driveFileId: 'DFX' });
    h.videos.deleteWithPurge(v.id, 1);
    const t = await (await h.call('POST', '/api/jobs/archive', 'job-secret')).text();
    const lines = t.trim().split('\n');
    assert.equal(lines[0], 'purging 1');
    assert.match(lines.at(-1), /purged=0 purgeFailed=1 status=fail$/);
    assert.equal(t.includes(v.id), false);
    assert.ok(h.videos.getPurge(v.id));
  } finally { console.error = err; if (prev === undefined) delete process.env.JOB_TOKEN; else process.env.JOB_TOKEN = prev; await h.close(); }
});

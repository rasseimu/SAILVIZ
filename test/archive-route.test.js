// test/archive-route.test.js — POST /api/jobs/archive(S6.5)。偽の R2/Drive。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startApi, skip } from './helpers/apiHarness.js';

const r2 = { accountId: 'a', bucket: 'b', accessKeyId: 'k', secretAccessKey: 's', fetch: async () => new Response('', { status: 500 }) };
const drive = { clientId: 'c', clientSecret: 's', refreshToken: 'r', fetch: async () => new Response('', { status: 500 }) };

async function withToken(fn) {
  const prev = process.env.JOB_TOKEN;
  process.env.JOB_TOKEN = 'job-secret';
  try { return await fn(); } finally { if (prev === undefined) delete process.env.JOB_TOKEN; else process.env.JOB_TOKEN = prev; }
}

test('401 without token, 401 with wrong token', { skip }, async () => withToken(async () => {
  const h = await startApi({ r2, drive });
  try {
    assert.equal((await h.call('POST', '/api/jobs/archive', null)).status, 401);
    assert.equal((await h.call('POST', '/api/jobs/archive', 'wrong')).status, 401);
    assert.equal((await h.call('POST', '/api/jobs/archive', 'job-secret-x')).status, 401);
  } finally { await h.close?.(); }
}));

test('401 when JOB_TOKEN is not configured', { skip }, async () => {
  const prev = process.env.JOB_TOKEN; delete process.env.JOB_TOKEN;
  const h = await startApi({ r2, drive });
  try { assert.equal((await h.call('POST', '/api/jobs/archive', 'anything')).status, 401); } finally {
    if (prev !== undefined) process.env.JOB_TOKEN = prev;
    await h.close?.();
  }
});

test('503 when drive or r2 is not configured', { skip }, async () => withToken(async () => {
  for (const extra of [{ r2, drive: null }, { r2: null, drive }]) {
    const h = await startApi(extra);
    try { assert.equal((await h.call('POST', '/api/jobs/archive', 'job-secret')).status, 503); } finally { await h.close?.(); }
  }
}));

test('200 streams a summary line (counts only) when authorized', { skip }, async () => withToken(async () => {
  const h = await startApi({ r2, drive });
  try {
    const r = await h.call('POST', '/api/jobs/archive', 'job-secret');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /^text\/plain/);
    const lines = (await r.text()).trim().split('\n');
    assert.equal(lines.at(-1), 'summary archived=0 failed=0 skipped=0 reclaimed=0 r2DeleteFailed=0 purged=0 purgeFailed=0 status=ok');
  } finally { await h.close?.(); }
}));

test('a failed video streams one line, summary says status=fail, no video id in the body', { skip }, async () => withToken(async () => {
  const h = await startApi({ r2, drive, authOptions: { now: () => 15 * 24 * 3600_000 } });
  try {
    h.videos.create({
      id: 'vid-secret-1', orgId: 'o_x', practiceDate: '2026-10-26', uploaderUserId: 'u1', originalName: 'a.mov', recordedAt: 1000,
      durationS: 10, sizeBytes: 100, storage: 'r2', r2Key: 'videos/o_x/2026-10-26/vid-secret-1.mp4', status: 'ready', createdAt: 0,
    });
    h.videos.claimBackup('vid-secret-1', 1, 0);
    h.videos.finishBackup('vid-secret-1', 1, { state: 'copied', driveFileId: 'F1', at: 1 });
    const errs = console.warn; console.warn = () => {};
    let text;
    try {
      const r = await h.call('POST', '/api/jobs/archive', 'job-secret');
      assert.equal(r.status, 200);
      text = await r.text();
    } finally { console.warn = errs; }
    const lines = text.trim().split('\n');
    assert.deepEqual(lines, ['video 1 failed', 'summary archived=0 failed=1 skipped=0 reclaimed=0 r2DeleteFailed=0 purged=0 purgeFailed=0 status=fail']);
    assert.equal(text.includes('vid-secret-1'), false);
    assert.equal(text.includes('o_x'), false);
    assert.equal(h.videos.get('vid-secret-1').status, 'ready');
  } finally { await h.close?.(); }
}));

test('workflow fails the job unless the last line says status=ok', () => {
  const yml = readFileSync(new URL('../.github/workflows/archive-nightly.yml', import.meta.url), 'utf8');
  assert.match(yml, /status=ok/);
  assert.match(yml, /exit 1/);
  assert.match(yml, /tail -n 1/);
  // 公開リポジトリ: 応答の本文(id を含みうる)をそのまま出さない設計であること
  assert.doesNotMatch(yml, /curl[^\n]*-fsS[^\n]*\|\s*jq/);
});

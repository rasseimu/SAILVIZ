// test/archive-route.test.js — POST /api/jobs/archive(S6.5)。偽の R2/Drive。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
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

test('200 with summary when authorized', { skip }, async () => withToken(async () => {
  const h = await startApi({ r2, drive });
  try {
    const r = await h.call('POST', '/api/jobs/archive', 'job-secret');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { archived: [], failed: [], skipped: [], reclaimed: [], r2DeleteFailed: [] });
  } finally { await h.close?.(); }
}));

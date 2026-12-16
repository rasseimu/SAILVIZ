// test/video-config.test.js — resolveVideoConfig: 環境変数から動画機能の設定を解決する純関数。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveVideoConfig } from '../server/config.js';

const R2 = { R2_ACCOUNT_ID: 'acc', R2_BUCKET: 'b', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's' };
const DRIVE = { GDRIVE_CLIENT_ID: 'c', GDRIVE_CLIENT_SECRET: 'cs', GDRIVE_REFRESH_TOKEN: 'rt' };

test('未設定なら r2・drive・jobToken は null、しきい値は既定', () => {
  assert.deepEqual(resolveVideoConfig({}), {
    r2: null, drive: null, jobToken: null,
    targetRatio: 1.5, targetMarginM: 15, targetMaxM: 300, archiveAfterMs: 10_800_000, archiveStaleMs: 7_200_000, putExpiresS: 43_200, getExpiresS: 7_200,
  });
});

test('全部そろった群だけ値になる', () => {
  const c = resolveVideoConfig({ ...R2, ...DRIVE, JOB_TOKEN: 'jt' });
  assert.deepEqual(c.r2, { accountId: 'acc', bucket: 'b', accessKeyId: 'k', secretAccessKey: 's' });
  assert.deepEqual(c.drive, { clientId: 'c', clientSecret: 'cs', refreshToken: 'rt', rootFolderName: 'SailViz' });
  assert.equal(c.jobToken, 'jt');
});

test('1 つでも欠けた群は null', () => {
  const { R2_BUCKET, ...r2Partial } = R2;
  assert.equal(resolveVideoConfig({ ...r2Partial, ...DRIVE }).r2, null);
  assert.notEqual(resolveVideoConfig({ ...r2Partial, ...DRIVE }).drive, null);
  assert.equal(resolveVideoConfig({ ...R2, GDRIVE_CLIENT_ID: 'c', GDRIVE_CLIENT_SECRET: '' }).drive, null);
});

// test/sigv4.test.js — SigV4 署名。期待値は AWS 公開のテストベクタ(コピー)。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signRequest, presignUrl } from '../server/domain/sigv4.js';

const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

// AWS SigV4 テストスイート get-vanilla(awslabs/aws-c-auth tests/aws-signing-test-suite/v4/get-vanilla)。
test('signRequest matches AWS test-suite get-vanilla', () => {
  const h = signRequest({
    method: 'GET', url: 'https://example.amazonaws.com/', headers: {}, payloadHash: EMPTY_SHA,
    region: 'us-east-1', service: 'service', accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', now: new Date('2015-08-30T12:36:00Z'),
  });
  assert.equal(h.Authorization,
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, '
    + 'Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
  assert.equal(h['x-amz-date'], '20150830T123600Z');
});

test('signRequest on s3 also signs x-amz-content-sha256', () => {
  const h = signRequest({
    method: 'PUT', url: 'https://acc.r2.cloudflarestorage.com/b/k?uploads=', headers: {}, payloadHash: EMPTY_SHA,
    region: 'auto', service: 's3', accessKeyId: 'AK', secretAccessKey: 'SK', now: new Date('2026-01-01T00:00:00Z'),
  });
  assert.equal(h['x-amz-content-sha256'], EMPTY_SHA);
  assert.match(h.Authorization, /SignedHeaders=host;x-amz-content-sha256;x-amz-date,/);
});

// S3 ドキュメント "Authenticating Requests: Using Query Parameters (AWS Signature Version 4)" の署名付き GET 例。
test('presignUrl matches the S3 docs presigned GET example', () => {
  const u = presignUrl({
    method: 'GET', url: 'https://examplebucket.s3.amazonaws.com/test.txt', region: 'us-east-1', service: 's3',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    now: new Date('2013-05-24T00:00:00Z'), expiresS: 86400,
  });
  assert.equal(u,
    'https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256'
    + '&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request'
    + '&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host'
    + '&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
});

test('presignUrl keeps and sorts existing query params', () => {
  const u = new URL(presignUrl({
    method: 'PUT', url: 'https://a.example/b/k?uploadId=U%2B1&partNumber=2', region: 'auto', service: 's3',
    accessKeyId: 'AK', secretAccessKey: 'SK', now: new Date('2026-01-01T00:00:00Z'), expiresS: 60,
  }));
  assert.equal(u.searchParams.get('partNumber'), '2');
  assert.equal(u.searchParams.get('uploadId'), 'U+1');
  assert.equal(u.searchParams.get('X-Amz-Expires'), '60');
  assert.match(u.searchParams.get('X-Amz-Signature'), /^[0-9a-f]{64}$/);
});

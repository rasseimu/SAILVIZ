// test/r2-client.test.js — R2 クライアント(fetch は差し替え)。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createR2Client } from '../server/storage/r2Client.js';

const mk = (responder) => {
  const calls = [];
  const fetch = async (url, init = {}) => { calls.push({ url: String(url), ...init }); return responder(String(url), init); };
  const r2 = createR2Client({
    accountId: 'acc', bucket: 'bkt', accessKeyId: 'AK', secretAccessKey: 'SK', fetch, now: () => Date.UTC(2026, 0, 1),
  });
  return { r2, calls };
};
const xml = (body, status = 200) => new Response(body, { status });

test('createMultipart sends POST ?uploads and returns UploadId', async () => {
  const { r2, calls } = mk(() => xml('<InitiateMultipartUploadResult><Bucket>bkt</Bucket><Key>k</Key><UploadId>UP-1</UploadId></InitiateMultipartUploadResult>'));
  assert.equal(await r2.createMultipart('videos/o/v1'), 'UP-1');
  assert.equal(calls[0].method, 'POST');
  assert.match(calls[0].url, /^https:\/\/acc\.r2\.cloudflarestorage\.com\/bkt\/videos\/o\/v1\?uploads=$/);
  assert.match(calls[0].headers.Authorization, /Credential=AK\/20260101\/auto\/s3\/aws4_request/);
});

test('complete posts parts XML in partNumber order', async () => {
  const { r2, calls } = mk(() => xml('<CompleteMultipartUploadResult><Key>k</Key></CompleteMultipartUploadResult>'));
  await r2.complete('k', 'UP-1', [{ partNumber: 2, etag: '"b"' }, { partNumber: 1, etag: '"a"' }]);
  assert.equal(calls[0].method, 'POST');
  assert.match(calls[0].url, /\?uploadId=UP-1$/);
  assert.equal(calls[0].body,
    '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"a"</ETag></Part>'
    + '<Part><PartNumber>2</PartNumber><ETag>"b"</ETag></Part></CompleteMultipartUpload>');
});

test('complete throws when R2 answers 200 with an Error body', async () => {
  const { r2 } = mk(() => xml('<Error><Code>InvalidPart</Code></Error>'));
  await assert.rejects(r2.complete('k', 'UP-1', [{ partNumber: 1, etag: '"a"' }]));
});

test('listParts parses PartNumber/ETag/Size and follows truncation', async () => {
  const pages = [
    '<ListPartsResult><IsTruncated>true</IsTruncated><NextPartNumberMarker>1</NextPartNumberMarker>'
    + '<Part><PartNumber>1</PartNumber><ETag>"a"</ETag><Size>8388608</Size></Part></ListPartsResult>',
    '<ListPartsResult><IsTruncated>false</IsTruncated><Part><PartNumber>2</PartNumber><ETag>"b"</ETag><Size>5</Size></Part></ListPartsResult>',
  ];
  const { r2, calls } = mk(() => xml(pages.shift()));
  assert.deepEqual(await r2.listParts('k', 'UP-1'), [
    { partNumber: 1, etag: '"a"', size: 8388608 }, { partNumber: 2, etag: '"b"', size: 5 },
  ]);
  assert.match(calls[1].url, /part-number-marker=1/);
});

test('presignPart / presignGet produce presigned URLs', () => {
  const { r2 } = mk(() => xml(''));
  const u = new URL(r2.presignPart('videos/o/v1', 'UP-1', 3, 43200));
  assert.equal(u.host, 'acc.r2.cloudflarestorage.com');
  assert.equal(u.pathname, '/bkt/videos/o/v1');
  assert.equal(u.searchParams.get('partNumber'), '3');
  assert.equal(u.searchParams.get('uploadId'), 'UP-1');
  assert.equal(u.searchParams.get('X-Amz-Expires'), '43200');
  const g = new URL(r2.presignGet('videos/o/v1', 7200));
  assert.equal(g.searchParams.get('X-Amz-Expires'), '7200');
});

test('head returns null on 404 and size otherwise; del tolerates 404', async () => {
  const { r2 } = mk((url, init) => (init.method === 'HEAD' && url.includes('missing') ? new Response(null, { status: 404 })
    : init.method === 'HEAD' ? new Response(null, { status: 200, headers: { 'content-length': '42' } }) : new Response(null, { status: 404 })));
  assert.equal(await r2.head('missing'), null);
  assert.deepEqual(await r2.head('here'), { size: 42 });
  await r2.del('missing');
});

test('complete throws when the 200 Error body has an XML prolog', async () => {
  const { r2 } = mk(() => xml('<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>InternalError</Code></Error>'));
  await assert.rejects(r2.complete('k', 'UP-1', [{ partNumber: 1, etag: '"a"' }]));
});

test('createMultipart signs content-type video/mp4', async () => {
  const { r2, calls } = mk(() => xml('<InitiateMultipartUploadResult><UploadId>UP-1</UploadId></InitiateMultipartUploadResult>'));
  await r2.createMultipart('videos/o/2026-10-26/v1.mp4');
  assert.equal(calls[0].headers['content-type'], 'video/mp4');
  assert.match(calls[0].headers.Authorization, /SignedHeaders=[^,]*content-type/);
});

test('presignGet asks R2 to answer with Content-Type video/mp4', () => {
  const { r2 } = mk(() => xml(''));
  const g = new URL(r2.presignGet('videos/o/2026-10-26/v1.mp4', 7200));
  assert.equal(g.searchParams.get('response-content-type'), 'video/mp4');
  assert.equal(g.pathname, '/bkt/videos/o/2026-10-26/v1.mp4');
});

test('abortMultipart sends DELETE with uploadId and treats 404 NoSuchUpload as ok', async () => {
  const { r2, calls } = mk(() => new Response(null, { status: 204 }));
  await r2.abortMultipart('videos/o/v1.mp4', 'UP-1');
  assert.equal(calls[0].method, 'DELETE');
  assert.match(calls[0].url, /^https:\/\/acc\.r2\.cloudflarestorage\.com\/bkt\/videos\/o\/v1\.mp4\?uploadId=UP-1$/);
  assert.match(calls[0].headers.Authorization, /Credential=AK\/20260101\/auto\/s3\/aws4_request/);
  const lost = mk(() => xml('<?xml version="1.0"?><Error><Code>NoSuchUpload</Code></Error>', 404));
  await lost.r2.abortMultipart('k', 'UP-1');
  const bad = mk(() => xml('<Error><Code>InternalError</Code></Error>', 500));
  await assert.rejects(bad.r2.abortMultipart('k', 'UP-1'), { code: 'InternalError' });
});

test('I2: abortMultipart and del pass the abort signal to fetch', async () => {
  const { r2, calls } = mk(() => new Response(null, { status: 204 }));
  const signal = new AbortController().signal;
  await r2.abortMultipart('k', 'UP', { signal });
  await r2.del('k', { signal });
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.signal === signal));
});

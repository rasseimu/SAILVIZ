// server/domain/sigv4.js
// AWS Signature V4(R2 の S3 互換 API 用)。純関数。
//   signRequest(...)  → ヘッダ(Authorization・x-amz-date、s3 なら x-amz-content-sha256)
//   presignUrl(...)   → クエリ署名の URL(ペイロードは UNSIGNED-PAYLOAD、署名ヘッダは host のみ)
// 署名の正しさは AWS 公開のテストベクタ(test/sigv4.test.js)で固定する。
import { createHash, createHmac } from 'node:crypto';

const sha256Hex = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const hmac = (key, s) => createHmac('sha256', key).update(s, 'utf8').digest();

// A-Za-z0-9-._~ 以外は全バイトを %XX にする。
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const canonicalPath = (u) => u.pathname.split('/').map((seg) => enc(decodeURIComponent(seg))).join('/') || '/';

// クエリを [キー, 値] に分けて符号化し、キー→値の順で並べて & で繋ぐ。
function canonicalQuery(params) {
  return [...params].map(([k, v]) => [enc(k), enc(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`).join('&');
}

const stamp = (now) => now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

function signature({ secretAccessKey, date, region, service, stringToSign }) {
  const k = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, date), region), service), 'aws4_request');
  return createHmac('sha256', k).update(stringToSign, 'utf8').digest('hex');
}

export function signRequest({ method, url, headers = {}, payloadHash, region, service, accessKeyId, secretAccessKey, now }) {
  const u = new URL(url);
  const amzDate = stamp(now);
  const date = amzDate.slice(0, 8);
  const out = {};
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  const signed = { ...out, host: out.host ?? u.host, 'x-amz-date': amzDate };
  // s3(R2 含む)は x-amz-content-sha256 を署名対象にして送る。汎用サービス(テストベクタ)は付けない。
  if (service === 's3') signed['x-amz-content-sha256'] = payloadHash;
  const names = Object.keys(signed).sort();
  const canonical = [
    method, canonicalPath(u), canonicalQuery(u.searchParams),
    names.map((n) => `${n}:${signed[n]}\n`).join(''), names.join(';'), payloadHash,
  ].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join('\n');
  const sig = signature({ secretAccessKey, date, region, service, stringToSign });
  const result = { ...headers, 'x-amz-date': amzDate };
  if (service === 's3') result['x-amz-content-sha256'] = payloadHash;
  result.Authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}`;
  return result;
}

export function presignUrl({ method, url, region, service, accessKeyId, secretAccessKey, now, expiresS }) {
  const u = new URL(url);
  const amzDate = stamp(now);
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${region}/${service}/aws4_request`;
  const params = [...u.searchParams, ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'], ['X-Amz-Credential', `${accessKeyId}/${scope}`],
    ['X-Amz-Date', amzDate], ['X-Amz-Expires', String(expiresS)], ['X-Amz-SignedHeaders', 'host']];
  const query = canonicalQuery(params);
  const canonical = [method, canonicalPath(u), query, `host:${u.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join('\n');
  const sig = signature({ secretAccessKey, date, region, service, stringToSign });
  return `${u.origin}${canonicalPath(u)}?${query}&X-Amz-Signature=${sig}`;
}

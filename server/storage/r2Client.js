// server/storage/r2Client.js
// Cloudflare R2(S3 互換)の最小クライアント。fetch と now は差し替え可能(テストは偽物)。
// ホストは ${accountId}.r2.cloudflarestorage.com、リージョン auto、パス形式 /${bucket}/${key}。
// XML は小さな正規表現で読む(UploadId・Part の PartNumber/ETag/Size・IsTruncated だけ)。
import { createHash } from 'node:crypto';
import { signRequest, presignUrl } from '../domain/sigv4.js';

const EMPTY_SHA = createHash('sha256').update('').digest('hex');
const VIDEO_TYPE = 'video/mp4';
const tag = (xml, name) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1] ?? null;

export function createR2Client({ accountId, bucket, accessKeyId, secretAccessKey, fetch: doFetch = globalThis.fetch, now = Date.now }) {
  const host = `${accountId}.r2.cloudflarestorage.com`;
  const base = { region: 'auto', service: 's3', accessKeyId, secretAccessKey };
  const urlOf = (key, query = '') => {
    const path = `/${bucket}/${key}`.split('/').map(encodeURIComponent).join('/');
    return `https://${host}${path}${query}`;
  };

  async function send(method, key, query, body, extraHeaders = {}, signal) {
    const payloadHash = body == null ? EMPTY_SHA : createHash('sha256').update(body, 'utf8').digest('hex');
    const url = urlOf(key, query);
    const headers = signRequest({ method, url, headers: extraHeaders, payloadHash, ...base, now: new Date(now()) });
    const res = await doFetch(url, { method, headers, ...(body == null ? {} : { body }), ...(signal ? { signal } : {}) });
    return res;
  }
  // 失敗(2xx 以外、または 200 でも本文が <Error>)は例外。本文の断片はログに出さないよう、ステータスだけ載せる。
  async function ok(res, what) {
    const text = await res.text();
    if (!res.ok || /^\s*(<\?xml[^>]*\?>\s*)?<Error>/.test(text)) {
      const code = tag(text, 'Code');
      throw Object.assign(new Error(`R2 ${what} failed: ${res.status}${code ? ` ${code}` : ''}`), { code });
    }
    return text;
  }

  return {
    async createMultipart(key) {
      // 完成したオブジェクトの Content-Type は開始時に決まる。AVPlayer は octet-stream を再生しない。
      const text = await ok(await send('POST', key, '?uploads=', null, { 'content-type': VIDEO_TYPE }), 'createMultipart');
      const id = tag(text, 'UploadId');
      if (!id) throw new Error('R2 createMultipart: no UploadId');
      return id;
    },

    presignPart: (key, uploadId, partNumber, expiresS) => presignUrl({
      method: 'PUT', url: urlOf(key, `?partNumber=${partNumber}&uploadId=${encodeURIComponent(uploadId)}`),
      ...base, now: new Date(now()), expiresS,
    }),

    async listParts(key, uploadId) {
      const parts = [];
      let marker = null;
      for (;;) {
        const q = `?uploadId=${encodeURIComponent(uploadId)}${marker ? `&part-number-marker=${marker}` : ''}`;
        const text = await ok(await send('GET', key, q), 'listParts');
        for (const m of text.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
          parts.push({ partNumber: Number(tag(m[1], 'PartNumber')), etag: tag(m[1], 'ETag'), size: Number(tag(m[1], 'Size')) });
        }
        if (tag(text, 'IsTruncated') !== 'true') break;
        marker = tag(text, 'NextPartNumberMarker');
        if (!marker) break;
      }
      return parts;
    },

    // 進行中のマルチパートを捨てる。もう無い(NoSuchUpload)のは成功扱い。
    async abortMultipart(key, uploadId, { signal } = {}) {
      try { await ok(await send('DELETE', key, `?uploadId=${encodeURIComponent(uploadId)}`, null, {}, signal), 'abortMultipart'); } catch (e) {
        if (e?.code !== 'NoSuchUpload') throw e;
      }
    },

    async complete(key, uploadId, parts) {
      const xml = '<CompleteMultipartUpload>'
        + [...parts].sort((a, b) => a.partNumber - b.partNumber)
          .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`).join('')
        + '</CompleteMultipartUpload>';
      await ok(await send('POST', key, `?uploadId=${encodeURIComponent(uploadId)}`, xml), 'complete');
    },

    // 1 回の PUT で送る小さい実体(写真)用。
    presignPut: (key, expiresS) => presignUrl({ method: 'PUT', url: urlOf(key), ...base, now: new Date(now()), expiresS }),

    // 古いオブジェクト(Content-Type なし)でも type で返させる。
    presignGet: (key, expiresS, type = VIDEO_TYPE) => presignUrl({
      method: 'GET', url: urlOf(key, `?response-content-type=${encodeURIComponent(type)}`), ...base, now: new Date(now()), expiresS,
    }),

    async getStream(key) {
      const res = await send('GET', key, '');
      if (!res.ok) throw new Error(`R2 get failed: ${res.status}`);
      return { body: res.body, size: Number(res.headers.get('content-length')) };
    },

    async head(key) {
      const res = await send('HEAD', key, '');
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`R2 head failed: ${res.status}`);
      return { size: Number(res.headers.get('content-length')) };
    },

    async del(key, { signal } = {}) {
      const res = await send('DELETE', key, '', null, {}, signal);
      if (!res.ok && res.status !== 404) throw new Error(`R2 delete failed: ${res.status}`);
    },
  };
}

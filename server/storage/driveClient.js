// server/storage/driveClient.js
// Google Drive の最小クライアント(Phase 6)。fetch と now は差し替え可能(テストは偽物)。
// 部の共有フォルダは部員のファイルも見る必要があるので、権限は drive(drive.file では見えない)。
// アクセストークンは期限の 60 秒前まで使い回す。フォルダ作成・再開可能アップロード・Range 付きの取得。
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable';
const FOLDER = 'application/vnd.google-apps.folder';

export function createDriveClient({ clientId, clientSecret, refreshToken, fetch: doFetch = globalThis.fetch, now = Date.now }) {
  let cached = null; // { token, expiresAt }

  async function accessToken(signal) {
    if (cached && now() < cached.expiresAt - 60_000) return cached.token;
    const res = await doFetch('https://oauth2.googleapis.com/token', {
      ...(signal ? { signal } : {}),
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }).toString(),
    });
    if (!res.ok) throw new Error(`Drive token failed: ${res.status}`);
    const j = await res.json();
    cached = { token: j.access_token, expiresAt: now() + Number(j.expires_in) * 1000 };
    return cached.token;
  }
  const authed = async (extra = {}, signal) => ({ authorization: `Bearer ${await accessToken(signal)}`, ...extra });
  const must = async (res, what) => {
    if (!res.ok) throw new Error(`Drive ${what} failed: ${res.status}`);
    return res.json();
  };

  async function findFolder(name, parentId) {
    const q = `name='${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' and '${parentId}' in parents and mimeType='${FOLDER}' and trashed=false`;
    const url = `${API}/files?${new URLSearchParams({ q, fields: 'files(id)', pageSize: '1' })}`;
    const j = await must(await doFetch(url, { headers: await authed() }), 'files.list');
    return j.files?.[0]?.id ?? null;
  }
  async function createFolder(name, parentId) {
    const res = await doFetch(`${API}/files?fields=id`, {
      method: 'POST', headers: await authed({ 'content-type': 'application/json' }),
      body: JSON.stringify({ name, parents: [parentId], mimeType: FOLDER }),
    });
    return (await must(res, 'files.create')).id;
  }

  const listAll = async (q, fields, opts = {}) => {
    const out = []; let pageToken = null;
    do {
      const p = new URLSearchParams({ q, fields: `nextPageToken,files(${fields})`, pageSize: '1000', ...(pageToken ? { pageToken } : {}) });
      const j = await must(await doFetch(`${API}/files?${p}`, { headers: await authed({}, opts.signal), ...(opts.signal ? { signal: opts.signal } : {}) }), 'files.list');
      out.push(...(j.files ?? [])); pageToken = j.nextPageToken ?? null;
    } while (pageToken);
    return out;
  };

  return {
    accessToken,

    // parentId の中の name のフォルダ。無ければ作る。
    ensureFolder: async (name, parentId) => (await findFolder(name, parentId)) ?? createFolder(name, parentId),

    // フォルダの中身。videoId・durationMs は、サーバが写したファイルなら付けた印から、部員のファイルなら Drive が調べた値から。
    async listChildren(folderId) {
      const fs = await listAll(`'${folderId}' in parents and trashed=false`, 'id,name,mimeType,size,createdTime,videoMediaMetadata(durationMillis),appProperties');
      return fs.map((f) => {
        const ms = f.appProperties?.sailvizDurationMs ?? f.videoMediaMetadata?.durationMillis;
        return {
          id: f.id, name: f.name, mimeType: f.mimeType, size: f.size == null ? null : Number(f.size), createdMs: Date.parse(f.createdTime),
          videoId: f.appProperties?.sailvizVideoId ?? null, durationMs: ms == null ? null : Number(ms),
        };
      });
    },

    // サーバが写した動画の写しの ID(動画の印で探す)。
    findByVideoId: async (videoId, opts) => (await listAll(
      `appProperties has { key='sailvizVideoId' and value='${videoId.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' } and trashed=false`, 'id', opts)).map((f) => f.id),

    // { size, trashed }。無ければ null。
    async getFile(fileId) {
      const res = await doFetch(`${API}/files/${encodeURIComponent(fileId)}?fields=size,trashed`, { headers: await authed() });
      if (res.status === 404) return null;
      const j = await must(res, 'files.get');
      return { size: Number(j.size), trashed: j.trashed === true };
    },

    async startResumable({ name, parentId, size, mimeType = 'video/mp4', videoId, durationMs }) {
      const res = await doFetch(UPLOAD, {
        method: 'POST',
        headers: await authed({
          'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': mimeType, 'x-upload-content-length': String(size),
        }),
        body: JSON.stringify({ name, parents: [parentId], mimeType, appProperties: { sailvizVideoId: videoId, sailvizDurationMs: String(durationMs) } }),
      });
      if (!res.ok) throw new Error(`Drive startResumable failed: ${res.status}`);
      const loc = res.headers.get('location');
      if (!loc) throw new Error('Drive startResumable: no Location');
      return loc;
    },

    async putChunk(sessionUrl, { start, end, total, body }) {
      const res = await doFetch(sessionUrl, {
        method: 'PUT', headers: await authed({ 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': String(end - start + 1) }), body,
      });
      if (res.status === 308) return { done: false };
      if (res.status === 200 || res.status === 201) return { done: true, fileId: (await res.json()).id };
      throw new Error(`Drive putChunk failed: ${res.status}`);
    },

    async getSize(fileId) {
      const j = await must(await doFetch(`${API}/files/${encodeURIComponent(fileId)}?fields=size`, { headers: await authed() }), 'files.get');
      return Number(j.size);
    },

    // ファイルを消す。もう無い(404)のは成功扱い。
    async del(fileId, { signal } = {}) {
      const res = await doFetch(`${API}/files/${encodeURIComponent(fileId)}`, { method: 'DELETE', headers: await authed({}, signal), ...(signal ? { signal } : {}) });
      if (!res.ok && res.status !== 404) throw new Error(`Drive files.delete failed: ${res.status}`);
    },

    // Range をそのまま Drive へ渡す。応答(206 など)はそのまま返す。
    async getRange(fileId, rangeHeader, { signal } = {}) {
      return doFetch(`${API}/files/${encodeURIComponent(fileId)}?alt=media`, {
        headers: await authed(rangeHeader ? { range: rangeHeader } : {}), ...(signal ? { signal } : {}),
      });
    },
  };
}

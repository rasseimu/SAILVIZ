// server/storage/driveClient.js
// Google Drive の最小クライアント(Phase 6)。fetch と now は差し替え可能(テストは偽物)。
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

  return {
    accessToken,

    // 'root' から順に、無い階層だけ作る。最後のフォルダの ID を返す。
    async ensureFolderPath(names) {
      let parent = 'root';
      for (const n of names) parent = (await findFolder(n, parent)) ?? (await createFolder(n, parent));
      return parent;
    },

    async startResumable({ name, parentId, size, mimeType = 'video/mp4' }) {
      const res = await doFetch(UPLOAD, {
        method: 'POST',
        headers: await authed({
          'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': mimeType, 'x-upload-content-length': String(size),
        }),
        body: JSON.stringify({ name, parents: [parentId], mimeType }),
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

    // 名前が一致するゴミ箱外のファイルの ID(アーカイブ中に消された動画の写しを探す)。
    async findByName(name, { signal } = {}) {
      const q = `name='${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' and trashed=false`;
      const url = `${API}/files?${new URLSearchParams({ q, fields: 'files(id)', pageSize: '100' })}`;
      const j = await must(await doFetch(url, { headers: await authed({}, signal), ...(signal ? { signal } : {}) }), 'files.list');
      return (j.files ?? []).map((f) => f.id);
    },

    // Range をそのまま Drive へ渡す。応答(206 など)はそのまま返す。
    async getRange(fileId, rangeHeader, { signal } = {}) {
      return doFetch(`${API}/files/${encodeURIComponent(fileId)}?alt=media`, {
        headers: await authed(rangeHeader ? { range: rangeHeader } : {}), ...(signal ? { signal } : {}),
      });
    },
  };
}

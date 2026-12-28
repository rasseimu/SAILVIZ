// server/routes/http.js
// ルートモジュール共通の HTTP ヘルパ(api.js から切り出し。挙動は不変)。
export function send(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

// 回数制限のキーにする接続元。Fly の後ろでは fly-client-ip が本来の接続元。
export const ipOf = (req) => String(req.headers['fly-client-ip'] || req.socket?.remoteAddress || 'unknown');

// 本文の上限の既定。練習の保存は背景地図と航跡で 11MB 程度になりうる(本番のメモリは 512MB)。
export const MAX_BODY_BYTES = 32 * 1024 * 1024;

const tooLarge = () => Object.assign(new Error('too large'), { code: 'too_large' });

// 上限超過は e.code='too_large'(api.js が 413 にする)。
export async function readBody(req, maxBytes = MAX_BODY_BYTES) {
  if (Number(req.headers['content-length']) > maxBytes) throw tooLarge(); // 申告の時点で超えていれば読まない
  const chunks = []; let size = 0;
  // for await を途中で抜けると既定では req が破棄されてソケットが切れ、413 が届かないので破棄させない。
  for await (const c of req.iterator({ destroyOnReturn: false })) {
    size += c.length; // 申告が無い・小さい場合にそなえて、読みながら数える
    if (size > maxBytes) throw tooLarge();
    chunks.push(c);
  }
  if (!chunks.length) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    // JSON.parse の例外メッセージには入力の断片が入る(パスワード等)ので、そのまま投げない。
    const e = new Error('bad json');
    e.code = 'bad_json';
    throw e;
  }
}

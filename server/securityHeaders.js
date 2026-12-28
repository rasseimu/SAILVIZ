// server/securityHeaders.js
// すべての応答に付けるヘッダー(index.js が API・静的配信の前に付ける)。
// CSP に default-src は付けない。背景地図・アバターなどの画像、手元の動画(blob:)・R2 の動画、
// 外部への接続(気象・AI・動画のアップロード)を止めないため。スクリプトは自分の配信分だけにする。
export const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'SAMEORIGIN',
  'content-security-policy': "script-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'",
};

export function setSecurityHeaders(res) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
}

// server/domain/shares.js
// 練習日の共有リンク(016。practice_shares)の入力検証(純関数。DB・HTTP・時刻に触れない)。
// 検証の戻り値は { ok:true, value } または { ok:false, message }(domain/comments.js と同じ形)。
//  - POST /api/shares の practiceDayId・permission
//  - POST /api/shares/open の token(合っているかは見ない。無効は呼び出し側が 404)
// 共有で何が読めるか・作れる人は domain/comments.js(readableViaShare・shareScopeFor・shareUsable。読める人の規則はそこに集めた)。

export const SHARE_PERMISSIONS = ['view', 'comment'];
export const SHARE_ID_MAX = 200; // practiceDayId・token の長さの上限

const bad = (message) => ({ ok: false, message });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const validStr = (v) => typeof v === 'string' && v.length >= 1 && v.length <= SHARE_ID_MAX;

export function validateShareCreate(body) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  if (!validStr(body.practiceDayId)) return bad(`practiceDayId は 1〜${SHARE_ID_MAX} 字の文字列にしてください`);
  if (!SHARE_PERMISSIONS.includes(body.permission)) return bad(`permission は ${SHARE_PERMISSIONS.join('・')} のどちらかにしてください`);
  return { ok: true, value: { practiceDayId: body.practiceDayId, permission: body.permission } };
}

export function validateShareOpen(body) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  if (!validStr(body.token)) return bad(`token は 1〜${SHARE_ID_MAX} 字の文字列にしてください`);
  return { ok: true, value: { token: body.token } };
}

// server/domain/blocks.js
// ブロック(017。user_blocks)の入力検証(純関数。DB・HTTP・時刻に触れない)。
// 検証の戻り値は { ok:true, value } または { ok:false, message }(domain/comments.js と同じ形)。
//  - POST /api/blocks の targetType・targetId(ブロックは、見ているコンテンツから作る。相手の userId は受け取らない)
// 対象を読めるか・作成者が誰かは、呼び出し側(routes/blocks.js。読める規則は server/targetAccess.js で通報と共有)。

export const BLOCK_TARGET_TYPES = ['race', 'video', 'comment'];
export const BLOCK_TARGET_ID_MAX = 200;

const bad = (message) => ({ ok: false, message });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function validateBlock(body) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  if (!BLOCK_TARGET_TYPES.includes(body.targetType)) return bad(`targetType は ${BLOCK_TARGET_TYPES.join('・')} のどれかにしてください`);
  if (typeof body.targetId !== 'string' || body.targetId.length < 1 || body.targetId.length > BLOCK_TARGET_ID_MAX) {
    return bad(`targetId は 1〜${BLOCK_TARGET_ID_MAX} 字の文字列にしてください`);
  }
  return { ok: true, value: { targetType: body.targetType, targetId: body.targetId } };
}

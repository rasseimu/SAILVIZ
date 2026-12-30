// server/domain/orgStorage.js
// 組織の保存容量の上限の規則(純関数)。GB は 10^9 バイト(R2 の課金と同じ数え方)。
export const GB = 1_000_000_000;
export const NEAR_RATIO = 0.8;
// 容量を増やすプラン。値段は画面の表示用で、実際の請求は Stripe の Price(STRIPE_PRICE_ID)。変えるときは両方を直す。
export const PAID_PLAN = { limitBytes: 100 * GB, priceYen: 500 };

// 使える契約(past_due は Stripe が再請求している間)。
const PAID = new Set(['active', 'trialing', 'past_due']);
// まだ終わっていない契約。新しい申し込みは受けない(支払いの管理から直してもらう)。
const OPEN = new Set([...PAID, 'unpaid', 'paused']);
export const isPaidStatus = (s) => PAID.has(s);
export const isOpenStatus = (s) => OPEN.has(s);

// 上限(バイト)。null は上限なし。freeBytes が null なら機能そのものがオフ。
// override(運営者が決めた値)があっても、支払っている組織の上限はプランの容量を下回らない。
export function limitFor({ freeBytes, unlimited = false, override = null, status = null }) {
  if (freeBytes == null || unlimited) return null;
  const base = override ?? freeBytes;
  return isPaidStatus(status) ? Math.max(base, PAID_PLAN.limitBytes) : base;
}

// 残りがこれより少なければ「いっぱい」とする(練習の動画 1 本も入らない)。小さい上限では 1%。
const FULL_MARGIN = GB / 10;
export function storageState(usedBytes, limitBytes) {
  if (limitBytes == null) return 'ok';
  if (usedBytes >= limitBytes || limitBytes - usedBytes < Math.min(FULL_MARGIN, limitBytes / 100)) return 'full';
  return usedBytes >= limitBytes * NEAR_RATIO ? 'near' : 'ok';
}

// server/domain/orgCleanup.js
// 容量の追加の契約が終わった組織の、上限を超えた分を消す規則(純関数)。時刻は epoch ms、日の区切りは日本時間。
import { KEEP_DAYS_AFTER_PLAN } from '../../src/storageplan.js';

export const DAY_MS = 86_400_000;
const JST_MS = 9 * 3600_000;
const live = (status) => status === 'active' || status === 'trialing';

// 支払い済みの期間の終わり(ms)。s は Stripe の契約、prev は保存してある行。
// 払い直しの間に Stripe の期間が先へ進んでも、最初に失敗した時点を動かさない。
export function paidUntil(s, prev) {
  const item = s.items?.data?.[0];
  const ms = (v) => (v == null ? null : v * 1000);
  const start = ms(item?.current_period_start ?? s.current_period_start);
  const end = ms(item?.current_period_end ?? s.current_period_end);
  if (live(s.status)) return end;
  if (s.status === 'incomplete' || s.status === 'incomplete_expired') return prev?.paidUntil ?? null; // 一度も払っていない契約。前の契約の終わりを残す
  if (prev?.subscriptionId === s.id && !live(prev.status) && prev.paidUntil != null) return prev.paidUntil;
  if (s.status === 'canceled' && s.cancellation_details?.reason !== 'payment_failed') {
    const ended = ms(s.ended_at);
    return ended == null ? end : end == null ? ended : Math.min(ended, end);
  }
  return start;
}

// 契約が終わる(終わった)時刻。続いている契約・契約したことがない組織は null。
export function endingAt(b) {
  if (!b?.subscriptionId) return null;
  if (live(b.status)) return b.cancelAtPeriodEnd ? b.periodEnd : null;
  return b.paidUntil;
}

// その時刻を含む日本時間の日の終わり。
const endOfDay = (t) => (Math.floor((t + JST_MS) / DAY_MS) + 1) * DAY_MS - JST_MS;
export const deadlineFor = (endsAt) => endOfDay(endsAt + KEEP_DAYS_AFTER_PLAN * DAY_MS);
// 最後の知らせが遅れたら、その分だけ期限を延ばす(知らせてから 2 日半より早くは消さない)。
export const deadlineAfterLastNotice = (deleteAt, sentAt) => Math.max(deleteAt, endOfDay(sentAt + 2.5 * DAY_MS));

// いま送る段階: 1=終わる予定、2=終わった、3=消す直前(夜間の実行で、およそ 3 日前になる)。
export function phaseAt(endsAt, now) {
  if (now < endsAt) return 1;
  return now < endsAt + (KEEP_DAYS_AFTER_PLAN - 3.5) * DAY_MS ? 2 : 3;
}

// 期限の表示用の日付(期限はその日いっぱい)。
export const deadlineText = (deleteAt) => new Date(deleteAt - 1).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'long', day: 'numeric' });

// 古い順の items([{ kind, id, bytes }]。動画が先)から、excess バイト以上空くまで選ぶ。
export function pickForCleanup(items, excess) {
  const out = []; let freed = 0;
  for (const it of items) {
    if (freed >= excess) break;
    out.push(it); freed += it.bytes;
  }
  return out;
}

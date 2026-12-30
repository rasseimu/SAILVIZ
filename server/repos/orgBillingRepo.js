// server/repos/orgBillingRepo.js
// 組織の保存容量と支払い(025)の DB 窓口。認可・Stripe の呼び出しは呼び出し側。
const DAY_MS = 86_400_000;
// 送りかけのまま放置された動画を数える期間。R2 は 7 日たった送りかけを自動で捨てる。
export const UPLOADING_COUNT_MS = 7 * DAY_MS;
// 写真の送りかけは 1 日で片付ける(jobs/purgePhotos.js の UPLOAD_STALE_MS)。
const PHOTO_UPLOADING_COUNT_MS = DAY_MS;

const billingRow = (r) => (r ? {
  orgId: r.org_id, checkoutSessionId: r.checkout_session_id ?? null, customerId: r.customer_id ?? null,
  subscriptionId: r.subscription_id ?? null, status: r.status ?? null, payerUserId: r.payer_user_id ?? null,
  periodEnd: r.period_end == null ? null : Number(r.period_end), cancelAtPeriodEnd: Number(r.cancel_at_period_end) === 1,
} : null);

export function createOrgBillingRepo({ db }) {
  const q = {
    used: db.prepare(`SELECT COALESCE(SUM(size_bytes), 0) AS n FROM videos
      WHERE org_id = ? AND status <> 'failed' AND NOT (status = 'uploading' AND COALESCE(upload_started_at, created_at, 0) <= ?)`),
    counted: db.prepare(`SELECT size_bytes AS n FROM videos
      WHERE id = ? AND status <> 'failed' AND NOT (status = 'uploading' AND COALESCE(upload_started_at, created_at, 0) <= ?)`),
    usedPhotos: db.prepare(`SELECT COALESCE(SUM(size_bytes + thumb_bytes), 0) AS n FROM photos
      WHERE org_id = ? AND NOT (status = 'uploading' AND created_at <= ?)`),
    countedPhoto: db.prepare(`SELECT size_bytes + thumb_bytes AS n FROM photos
      WHERE id = ? AND NOT (status = 'uploading' AND created_at <= ?)`),
    storage: db.prepare('SELECT * FROM org_storage WHERE org_id = ?'),
    setLevel: db.prepare(`INSERT INTO org_storage (org_id, notified_level) VALUES (?, ?)
      ON CONFLICT(org_id) DO UPDATE SET notified_level = excluded.notified_level`),
    billing: db.prepare('SELECT * FROM org_billing WHERE org_id = ?'),
    byPayer: db.prepare('SELECT * FROM org_billing WHERE payer_user_id = ? AND subscription_id IS NOT NULL ORDER BY org_id'),
    setCheckout: db.prepare(`INSERT INTO org_billing (org_id, checkout_session_id, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(org_id) DO UPDATE SET checkout_session_id = excluded.checkout_session_id, updated_at = excluded.updated_at`),
    setSub: db.prepare(`INSERT INTO org_billing (org_id, customer_id, subscription_id, status, payer_user_id, period_end, cancel_at_period_end, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(org_id) DO UPDATE SET customer_id = excluded.customer_id, subscription_id = excluded.subscription_id, status = excluded.status,
        payer_user_id = excluded.payer_user_id, period_end = excluded.period_end, cancel_at_period_end = excluded.cancel_at_period_end, updated_at = excluded.updated_at`),
    orphans: db.prepare(`SELECT b.* FROM org_billing b LEFT JOIN users u ON u.id = b.payer_user_id
      WHERE b.subscription_id IS NOT NULL AND (b.status IN ('past_due','unpaid','paused') OR (b.status IN ('active','trialing') AND b.cancel_at_period_end = 0)) AND (u.id IS NULL OR u.deleted_at IS NOT NULL)`),
  };
  return {
    // 動画と写真の合計。
    usedBytes: (orgId, nowMs) => Number(q.used.get(orgId, nowMs - UPLOADING_COUNT_MS).n) + Number(q.usedPhotos.get(orgId, nowMs - PHOTO_UPLOADING_COUNT_MS).n),
    // その動画が、いま使用量に数えられている分(古い送りかけ・失敗は 0)。
    countedBytes: (videoId, nowMs) => Number(q.counted.get(videoId, nowMs - UPLOADING_COUNT_MS)?.n ?? 0),
    countedPhotoBytes: (photoId, nowMs) => Number(q.countedPhoto.get(photoId, nowMs - PHOTO_UPLOADING_COUNT_MS)?.n ?? 0),
    limitOverride(orgId) { const v = q.storage.get(orgId)?.limit_bytes; return v == null ? null : Number(v); },
    notifiedLevel: (orgId) => Number(q.storage.get(orgId)?.notified_level ?? 0),
    setNotifiedLevel: (orgId, level) => { q.setLevel.run(orgId, level); },
    getBilling: (orgId) => billingRow(q.billing.get(orgId)),
    listByPayer: (userId) => q.byPayer.all(userId).map(billingRow),
    setCheckoutSession: (orgId, id, nowMs) => { q.setCheckout.run(orgId, id, nowMs); },
    setSubscription(orgId, s, nowMs) {
      q.setSub.run(orgId, s.customerId, s.subscriptionId, s.status, s.payerUserId, s.periodEnd, s.cancelAtPeriodEnd ? 1 : 0, nowMs);
    },
    // 支払った人が退会したのに、まだ続く契約。
    listOrphans: () => q.orphans.all().map(billingRow),
  };
}

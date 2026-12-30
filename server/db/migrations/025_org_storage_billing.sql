-- 025_org_storage_billing.sql — 組織ごとの保存容量の上限と、容量を増やす支払い(Stripe)。
-- org_storage: 運営者が決めた組織ごとの上限(limit_bytes。NULL なら既定)と、管理者へ送った知らせの段階(0・80・100)。
-- videos.upload_started_at: アップロードをやり直した時刻(NULL なら created_at)。送りかけの動画を容量に数える期間の起点。
-- org_billing: 組織ごとに 1 行。checkout_session_id は、まだ終わっていない申し込みの画面(二重の申し込みを防ぐ)。
CREATE TABLE org_storage (
  org_id TEXT PRIMARY KEY,
  limit_bytes INTEGER CHECK (limit_bytes >= 0),
  notified_level INTEGER NOT NULL DEFAULT 0
);
ALTER TABLE videos ADD COLUMN upload_started_at INTEGER;
CREATE TABLE org_billing (
  org_id TEXT PRIMARY KEY,
  checkout_session_id TEXT,
  customer_id TEXT,
  subscription_id TEXT,
  status TEXT,
  payer_user_id TEXT,
  period_end INTEGER,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER
);

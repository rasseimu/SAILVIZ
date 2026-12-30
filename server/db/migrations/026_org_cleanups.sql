-- 026_org_cleanups.sql — 容量の追加の契約が終わった組織で、無料の上限を超えた分を消す予定。
-- org_billing.paid_until: 支払い済みの期間の終わり(支払いに失敗したら、失敗した期間の始まり)。
-- org_cleanups: 組織ごとに 1 行。phase は管理者へ送れた知らせ(1=終わる予定・2=終わった・3=消す直前)。
-- decision は運営者の判断('delete'|'wait'。NULL はまだ)。delete_at は知らせた期限で、これより前には消さない。
ALTER TABLE org_billing ADD COLUMN paid_until INTEGER;
CREATE TABLE org_cleanups (
  org_id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  ends_at INTEGER NOT NULL,
  delete_at INTEGER NOT NULL,
  phase INTEGER NOT NULL DEFAULT 0,
  operator_mailed_at INTEGER,
  decision TEXT CHECK (decision IN ('delete', 'wait')),
  done_at INTEGER
);

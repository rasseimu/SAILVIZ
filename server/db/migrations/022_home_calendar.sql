-- 022_home_calendar.sql — ホームのカレンダー(練習日・大会の日)と、練習日ごとの本人の目標、反省の練習日。
-- 021 は動画の自動バックアップ(feat/drive-auto-backup)が使うので空けてある(適用済みかは番号ごとに見るので、後から入っても当たる)。
-- 001 以降と同じく外部キー制約は付けない。時刻は epoch ms(INTEGER)、日付は 'YYYY-MM-DD'(TEXT、JST)。

-- 予定の 1 日。org_id があれば組織のもの(部員なら誰でも読み書き)、無ければ owner_user_id 本人のもの。
--   kind: practice = 練習(name・venue は NULL)、race = 大会(name は必須)。note は連絡事項(50 字まで)。
-- 何日も続く大会は 1 日 1 行。
CREATE TABLE calendar_days (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  owner_user_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('practice','race')),
  date TEXT NOT NULL,
  name TEXT,
  venue TEXT,
  note TEXT,
  created_by_user_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((org_id IS NULL) <> (owner_user_id IS NULL))
);
CREATE INDEX idx_calendar_days_org ON calendar_days (org_id, date);
CREATE INDEX idx_calendar_days_owner ON calendar_days (owner_user_id, date);
-- 練習は同じ日に 1 件だけ(2 人が同時に入れても重ならない)。
CREATE UNIQUE INDEX idx_calendar_days_org_practice ON calendar_days (org_id, date) WHERE kind = 'practice' AND org_id IS NOT NULL;
CREATE UNIQUE INDEX idx_calendar_days_owner_practice ON calendar_days (owner_user_id, date) WHERE kind = 'practice' AND owner_user_id IS NOT NULL;

-- 練習日ごとの本人の目標。本人だけが読める。
CREATE TABLE practice_goals (
  user_id TEXT NOT NULL,
  date TEXT NOT NULL,
  text TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, date)
);

-- note(反省ページの反省)が、どの日の練習の反省か。無ければ書いた日(既存の行も NULL)。
ALTER TABLE comments ADD COLUMN practice_date TEXT;

-- 010_videos.sql — 練習動画(Phase 6)。動画 1 本 = 1 行。実体は R2(アップロード中・直近)か Drive(アーカイブ後)。
-- status 'archiving' は内部用: アーカイブジョブの確保印(2 回の実行が同じ動画を二重に移さない)。API では ready として返す。
CREATE TABLE videos (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  practice_date TEXT NOT NULL,
  uploader_user_id TEXT NOT NULL,
  original_name TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  duration_s REAL NOT NULL,
  size_bytes INTEGER NOT NULL,
  offset_ms INTEGER NOT NULL DEFAULT 0,
  storage TEXT NOT NULL CHECK (storage IN ('r2', 'drive')),
  r2_key TEXT,
  r2_upload_id TEXT,
  drive_file_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('uploading', 'ready', 'archiving', 'archived', 'failed')),
  visibility TEXT NOT NULL DEFAULT 'org',
  filmed_from_session_id TEXT,
  target_session_id TEXT,
  target_confidence TEXT NOT NULL DEFAULT 'none' CHECK (target_confidence IN ('high', 'low', 'none')),
  target_source TEXT NOT NULL DEFAULT 'auto' CHECK (target_source IN ('auto', 'manual')),
  also_in_shot TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER,
  archived_at INTEGER,
  r2_deleted_at INTEGER,
  UNIQUE (org_id, uploader_user_id, original_name, recorded_at)
);
CREATE INDEX idx_videos_day ON videos (org_id, practice_date, recorded_at);
CREATE INDEX idx_videos_status ON videos (status, created_at);

-- 記録の役割。safety(伴走艇)は艇番・乗員なしで登録できる。既存の行は sailing に埋まる。
ALTER TABLE rec_sessions ADD COLUMN role TEXT NOT NULL DEFAULT 'sailing' CHECK (role IN ('sailing', 'safety'));

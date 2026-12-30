-- 024_photos.sql — 練習の写真。写真 1 枚 = 1 行。実体は R2(大きい絵と、一覧用の小さい絵)。
-- 動画(010)とは別の表・別の API にする(古い版のアプリの動画の一覧に、写真を混ぜない)。時刻は epoch ms。
CREATE TABLE photos (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  practice_date TEXT NOT NULL,
  uploader_user_id TEXT NOT NULL,
  original_name TEXT NOT NULL,
  taken_at INTEGER NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  thumb_bytes INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  thumb_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('uploading', 'ready')),
  created_at INTEGER NOT NULL,
  UNIQUE (org_id, uploader_user_id, original_name, taken_at)
);
CREATE INDEX idx_photos_day ON photos (org_id, practice_date, taken_at);
CREATE INDEX idx_photos_status ON photos (status, created_at);

-- 削除待ち。写真の行を消すのと同じトランザクションで入れ、R2 の実体を消せたら行を消す(012 の video_purges と同じ考え方)。
CREATE TABLE photo_purges (
  photo_id TEXT PRIMARY KEY,
  r2_key TEXT NOT NULL,
  thumb_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 通報の対象に 'photo' を足す。CHECK を変えるため作り直す(018・023 と同じやり方)。
CREATE TABLE reports_new (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK (target_type IN ('race','video','comment','photo')),
  target_id TEXT NOT NULL,
  reporter_user_id TEXT,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
INSERT INTO reports_new (rowid, id, target_type, target_id, reporter_user_id, reason, created_at)
  SELECT rowid, id, target_type, target_id, reporter_user_id, reason, created_at FROM reports ORDER BY rowid;
DROP TABLE reports;
ALTER TABLE reports_new RENAME TO reports;

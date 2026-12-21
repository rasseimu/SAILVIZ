-- 016_field_redesign.sql — アプリの刷新(ホーム・ロードマップ・練習・レース・共有)で要る列と表。
-- 後続の機能(コメント・レース・共有・通報)の表もここでまとめて作る(未リリースの間は、変更もこのファイルへ入れる)。
-- 001 以降と同じく外部キー制約は付けない(練習の削除・退会で行を消す順序に縛られないため。消し方は db/eraseUserData.js)。
-- 時刻は epoch ms(INTEGER)。日付は 'YYYY-MM-DD'(TEXT)。

-- 立場。登録のとき任意で選ぶ。NULL = 未選択(既存のアカウントは全員 NULL)。coach は組織の目標を書き換えられる。
ALTER TABLE users ADD COLUMN account_kind TEXT CHECK (account_kind IN ('player','coach','ob'));

-- 組織の目標(組織の部員が読み、管理者か coach が書く)。期間は開始日(goal_start_date)から goal_weeks 週。
ALTER TABLE orgs ADD COLUMN goal TEXT;
ALTER TABLE orgs ADD COLUMN goal_start_date TEXT;
ALTER TABLE orgs ADD COLUMN goal_weeks INTEGER;

-- 個人の目標の期間。Web の互換 API(db/roadmapSync.js)は goal・milestones・extra だけ書くので、この 2 列は同期で消えない。
ALTER TABLE roadmaps ADD COLUMN goal_start_date TEXT;
ALTER TABLE roadmaps ADD COLUMN goal_weeks INTEGER;

-- 個人の大会の予定。pinned = ホームに出す 1 件(同じ人の中で 1 つだけ立てる)。
CREATE TABLE user_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  event_date TEXT NOT NULL,
  venue TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_user_events_user ON user_events (user_id, event_date);

-- コメント(練習日・記録・動画につく)。動画の瞬間コメントは position_ms、良い点・課題は tag。旧 video_comments(009)とは別。
CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  target_type TEXT NOT NULL CHECK (target_type IN ('day','session','video')),
  target_id TEXT NOT NULL,
  position_ms INTEGER CHECK (position_ms >= 0),
  tag TEXT CHECK (tag IN ('good','issue')),
  text TEXT NOT NULL,
  author_user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_comments_target ON comments (target_type, target_id, created_at);

-- レース。visibility: org = 組織の部員だけ、public = 誰でも。作った人が退会しても残す(created_by_user_id を NULL にする)。
CREATE TABLE races (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  ended_at INTEGER,
  venue TEXT,
  venue_lat REAL,
  venue_lon REAL,
  class_name TEXT,
  course TEXT,
  finish_line TEXT,
  visibility TEXT NOT NULL CHECK (visibility IN ('org','public')),
  org_id TEXT,
  created_by_user_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_races_starts ON races (starts_at);

-- レースへの参加(1 人 1 レースに 1 件)。session_id = 参加中に録る記録。乗員の氏名は持たない(艇番と display_name だけ)。
CREATE TABLE race_entries (
  id TEXT PRIMARY KEY,
  race_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  session_id TEXT,
  boat_no TEXT NOT NULL,
  display_name TEXT,
  finished_ms INTEGER,
  finish_source TEXT CHECK (finish_source IN ('auto','manual')),
  joined_at INTEGER NOT NULL,
  UNIQUE (race_id, user_id)
);
CREATE INDEX idx_race_entries_session ON race_entries (session_id);

-- レース中の位置(参加 1 件ごとの点列)。t は epoch ms。
CREATE TABLE race_live_points (
  entry_id TEXT NOT NULL,
  t INTEGER NOT NULL,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  speed REAL,
  PRIMARY KEY (entry_id, t)
);

-- レースに共有した動画。
CREATE TABLE race_videos (
  race_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  shared_by_user_id TEXT NOT NULL,
  shared_at INTEGER NOT NULL,
  PRIMARY KEY (race_id, video_id)
);

-- ペナルティ(360 度・720 度の旋回など)。source = auto は GPS からの推定(画面でも推定と分かるようにする)、manual は本人・運営の入力。
CREATE TABLE race_penalties (
  id TEXT PRIMARY KEY,
  race_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('turn360','turn720','other')),
  source TEXT NOT NULL CHECK (source IN ('auto','manual')),
  t INTEGER,
  lat REAL,
  lon REAL,
  cancelled_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_race_penalties_race ON race_penalties (race_id);

-- 練習日の共有リンク。scope: own = 自分の記録だけ、team = 組織の記録も。permission: view = 見るだけ、comment = コメントも書ける。
CREATE TABLE practice_shares (
  id TEXT PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  practice_day_id TEXT NOT NULL,
  created_by_user_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('own','team')),
  permission TEXT NOT NULL CHECK (permission IN ('view','comment')),
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);

-- 共有リンクを開いて見られるようになった人。
CREATE TABLE practice_share_grants (
  share_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (share_id, user_id)
);

-- 通報(レース・動画・コメント)。通報した人が退会したら reporter_user_id を NULL にして残す。
CREATE TABLE reports (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK (target_type IN ('race','video','comment')),
  target_id TEXT NOT NULL,
  reporter_user_id TEXT,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

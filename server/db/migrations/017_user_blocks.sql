-- 017_user_blocks.sql — ユーザーのブロック(アプリのコメント・動画・レースを、ブロックした人の画面から隠す)。
-- 001 以降と同じく外部キー制約は付けない(退会で行を消す順序に縛られないため。消し方は db/eraseUserData.js)。
-- 時刻は epoch ms(INTEGER)。id はブロックごとの不透明な ID(相手の userId を含めない)。同じ人は 1 人につき 1 行。
CREATE TABLE user_blocks (
  id TEXT PRIMARY KEY,
  blocker_user_id TEXT NOT NULL,
  blocked_user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (blocker_user_id, blocked_user_id)
);
-- 退会で「ブロックされた行」を探すときに引く(blocker 側は UNIQUE の索引で引ける)。
CREATE INDEX idx_user_blocks_blocked ON user_blocks (blocked_user_id);

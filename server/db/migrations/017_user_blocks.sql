-- 017_user_blocks.sql — ユーザーのブロック(アプリのコメント・動画・レースを、ブロックした人の画面から隠す)。
-- 001 以降と同じく外部キー制約は付けない(退会で行を消す順序に縛られないため。消し方は db/eraseUserData.js)。
-- 時刻は epoch ms(INTEGER)。id はブロックごとの不透明な ID(相手の userId を含めない)。同じ人は 1 人につき 1 行。
-- label: NULL = 一覧にその人のアカウントの表示名を出す。入っていれば、名前の代わりにその言葉を出す。
--   全体公開のレース(レースの API が作成者の名前を出さない)など、名前を出さない対象から作ったブロックに付ける(routes/blocks.js)。
--   あとで名前を出してよい対象(コメントなど)から同じ人をブロックし直すと NULL に戻る(blocksRepo.add)。
CREATE TABLE user_blocks (
  id TEXT PRIMARY KEY,
  blocker_user_id TEXT NOT NULL,
  blocked_user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  label TEXT,
  UNIQUE (blocker_user_id, blocked_user_id)
);
-- 退会で「ブロックされた行」を探すときに引く(blocker 側は UNIQUE の索引で引ける)。
CREATE INDEX idx_user_blocks_blocked ON user_blocks (blocked_user_id);

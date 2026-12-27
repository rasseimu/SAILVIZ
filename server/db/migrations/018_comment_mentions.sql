-- 018_comment_mentions.sql — コメントのメンション・属性・時刻・レースと、反省ページで書く反省(note)。
-- target_type の CHECK に 'note' を足すため comments を作り直す(SQLite は CHECK を後から変えられない)。既存の行と索引はそのまま移す。
-- 001 以降と同じく外部キー制約は付けない。時刻は epoch ms(INTEGER)。
--   note       反省ページで書いた反省。target_id は書いた本人の ID、org_id は NULL。本人だけが読める。
--   at_ms      コメントが指す海上の時刻。無ければ NULL(既存の行も NULL。過去にさかのぼって判定しない)
--   attributes JSON 配列(rig・upwind・reach・downwind・tactics の重複なし)
--   race_id    書いた時点で、その時刻に開催中だったレース。無ければ NULL(レースを消したら NULL に戻す)

CREATE TABLE comments_new (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  target_type TEXT NOT NULL CHECK (target_type IN ('day','session','video','note')),
  target_id TEXT NOT NULL,
  position_ms INTEGER CHECK (position_ms >= 0),
  tag TEXT CHECK (tag IN ('good','issue')),
  text TEXT NOT NULL,
  author_user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  at_ms INTEGER,
  attributes TEXT NOT NULL DEFAULT '[]',
  race_id TEXT
);
INSERT INTO comments_new (rowid, id, org_id, target_type, target_id, position_ms, tag, text, author_user_id, created_at, updated_at)
  SELECT rowid, id, org_id, target_type, target_id, position_ms, tag, text, author_user_id, created_at, updated_at FROM comments ORDER BY rowid;
DROP TABLE comments;
ALTER TABLE comments_new RENAME TO comments;
CREATE INDEX idx_comments_target ON comments (target_type, target_id, created_at);
-- 反省の一覧(自分が書いた分)と退会の消去が引く。
CREATE INDEX idx_comments_author ON comments (author_user_id, created_at);

-- メンションされた人(宛先)。宛先の無いコメントは、書いた本人宛て。
CREATE TABLE comment_mentions (
  comment_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  PRIMARY KEY (comment_id, user_id)
);
CREATE INDEX idx_comment_mentions_user ON comment_mentions (user_id);

-- コメントを消す場所は複数ある(本人の削除・記録や動画の削除・練習の削除・取り込み・退会)。宛先の消し漏れが無いよう、ここで消す。
CREATE TRIGGER trg_comments_delete_mentions AFTER DELETE ON comments
BEGIN
  DELETE FROM comment_mentions WHERE comment_id = OLD.id;
END;

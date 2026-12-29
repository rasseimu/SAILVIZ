-- 023_shared_goals_notes.sql — 練習の目標と反省(note)を部員に見せる印と、目標・反省へのコメント。
-- 見せる印は組織の ID(org_id)。無ければ(既存の行・古い版のアプリで書いた分)本人だけが読める。
--   practice_goals.org_id  この組織の部員が読める目標
--   comments.org_id        note にも入るようになる(この組織の部員が読める反省)。既存の note は NULL のまま
-- target_type の CHECK に 'goal'(目標へのコメント。target_id は「書いた人の ID:日付」)と
-- 'comment'(反省・コメントへの返信。target_id は comments.id)を足すため、comments を作り直す(018 と同じやり方)。
ALTER TABLE practice_goals ADD COLUMN org_id TEXT;
CREATE INDEX idx_practice_goals_org ON practice_goals (org_id, date);

DROP TRIGGER trg_comments_delete_mentions;
CREATE TABLE comments_new (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  target_type TEXT NOT NULL CHECK (target_type IN ('day','session','video','note','goal','comment')),
  target_id TEXT NOT NULL,
  position_ms INTEGER CHECK (position_ms >= 0),
  tag TEXT CHECK (tag IN ('good','issue')),
  text TEXT NOT NULL,
  author_user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  at_ms INTEGER,
  attributes TEXT NOT NULL DEFAULT '[]',
  race_id TEXT,
  practice_date TEXT
);
INSERT INTO comments_new (rowid, id, org_id, target_type, target_id, position_ms, tag, text, author_user_id, created_at, updated_at, at_ms, attributes, race_id, practice_date)
  SELECT rowid, id, org_id, target_type, target_id, position_ms, tag, text, author_user_id, created_at, updated_at, at_ms, attributes, race_id, practice_date FROM comments ORDER BY rowid;
DROP TABLE comments;
ALTER TABLE comments_new RENAME TO comments;
CREATE INDEX idx_comments_target ON comments (target_type, target_id, created_at);
CREATE INDEX idx_comments_author ON comments (author_user_id, created_at);
CREATE INDEX idx_comments_org ON comments (org_id, created_at);

-- どこから消しても、宛先と、付いた返信・コメントが残らないようにする。
CREATE TRIGGER trg_comments_delete_mentions AFTER DELETE ON comments
BEGIN
  DELETE FROM comment_mentions WHERE comment_id = OLD.id;
END;
CREATE TRIGGER trg_comments_delete_replies AFTER DELETE ON comments WHEN OLD.target_type <> 'comment'
BEGIN
  DELETE FROM comments WHERE target_type = 'comment' AND target_id = OLD.id;
END;
CREATE TRIGGER trg_practice_goals_delete_comments AFTER DELETE ON practice_goals
BEGIN
  DELETE FROM comments WHERE target_type = 'goal' AND target_id = OLD.user_id || ':' || OLD.date;
END;

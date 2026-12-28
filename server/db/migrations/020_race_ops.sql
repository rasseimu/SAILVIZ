-- 020_race_ops.sql — レース運営(運営の画面)。
--   race_ops        運営の進行の状態(旗・秒読み・レースの記録)。state は JSON(domain/raceOps.js の形)。version は書き込みの競合を防ぐ番号。
--   race_committee  レースの運営に登録した人。作った人は入れない(作った人は常に運営)。source: manual = 1 人ずつ、team = 「チーム全員」。
--   first_finish_at 区切ったレースの「1 着ゴール」の時刻(押していなければ NULL)。
--   code            記号に UFD(U 旗の失格)・BFD(黒色旗の失格)を足す。SQLite は CHECK を後から変えられないので表を作り直す。
--   public_id       運営を ID で足すための 8 桁の公開 ID(メールや内部の userId は出さない)。必要になったときに割り当てる。
-- 001 以降と同じく外部キー制約は付けない(消し方は repos/racesRepo.js・db/eraseUserData.js)。時刻は epoch ms(INTEGER)。

CREATE TABLE race_ops (
  race_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE race_committee (
  race_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('manual','team')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (race_id, user_id)
);
CREATE INDEX idx_race_committee_user ON race_committee (user_id);

ALTER TABLE race_rounds ADD COLUMN first_finish_at INTEGER;

CREATE TABLE race_round_results_new (
  round_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  finished_ms INTEGER,
  finish_source TEXT CHECK (finish_source IN ('auto','manual')),
  code TEXT CHECK (code IN ('DNF','DNS','OCS','DSQ','UFD','BFD')),
  PRIMARY KEY (round_id, entry_id)
);
INSERT INTO race_round_results_new (rowid, round_id, entry_id, finished_ms, finish_source, code)
  SELECT rowid, round_id, entry_id, finished_ms, finish_source, code FROM race_round_results ORDER BY rowid;
DROP TABLE race_round_results;
ALTER TABLE race_round_results_new RENAME TO race_round_results;
CREATE INDEX idx_race_round_results_entry ON race_round_results (entry_id);

ALTER TABLE users ADD COLUMN public_id TEXT;
CREATE UNIQUE INDEX idx_users_public_id ON users (public_id) WHERE public_id IS NOT NULL;

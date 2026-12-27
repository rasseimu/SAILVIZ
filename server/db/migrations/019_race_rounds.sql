-- 019_race_rounds.sql — 1 日に何本も行うレースの区切り。races の 1 行 = 1 日(1 つの大会・練習会)、race_rounds の 1 行 = その中の「Nレース目」。
-- 区切りの無い races は、これまでどおり 1 本だけのレースとして読む(既存の行は変えない)。
-- 016 と同じく外部キー制約は付けない(消し方は repos/racesRepo.js・db/eraseUserData.js)。時刻は epoch ms(INTEGER)。

-- カットレースの数(総合ポイントから除く、いちばん悪いレースの数)。
ALTER TABLE races ADD COLUMN discards INTEGER NOT NULL DEFAULT 0 CHECK (discards IN (0,1));

-- レースの区切り。何レース目かは starts_at の順。線は [[lat,lon],[lat,lon]] の JSON(スタートラインは無くてもよい)。
-- wind_deg は航跡から計算した風向の推定(風が吹いてくる向き。度)。計算できなければ NULL。
CREATE TABLE race_rounds (
  id TEXT PRIMARY KEY,
  race_id TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  goal_at INTEGER NOT NULL,
  start_line TEXT,
  finish_line TEXT,
  wind_deg REAL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (goal_at > starts_at)
);
CREATE INDEX idx_race_rounds_race ON race_rounds (race_id, starts_at);

-- 区切ったレースごとの、艇の結果。finished_ms の finish_source = auto は GPS からの推定、manual は手入力。
-- code = 運営が手で付けた記号(NULL = 航跡のとおり)。行が無い艇は、フィニッシュなし・記号なしと同じ。
CREATE TABLE race_round_results (
  round_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  finished_ms INTEGER,
  finish_source TEXT CHECK (finish_source IN ('auto','manual')),
  code TEXT CHECK (code IN ('DNF','DNS','OCS','DSQ')),
  PRIMARY KEY (round_id, entry_id)
);
CREATE INDEX idx_race_round_results_entry ON race_round_results (entry_id);

-- 参加に、前に付けていた記録。1 日の途中で記録を止めて録り直したとき、いまの記録(race_entries.session_id)の前の分も航跡に使う。
CREATE TABLE race_entry_past_sessions (
  entry_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  PRIMARY KEY (entry_id, session_id)
);
CREATE INDEX idx_race_entry_past_sessions_session ON race_entry_past_sessions (session_id);

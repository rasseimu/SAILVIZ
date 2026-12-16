-- 012_video_purges.sql — 動画の削除待ち(Phase 6)。動画を消すと同じトランザクションでここへ 1 行入れ、
-- R2・Drive の実体は後から消す(失敗しても忘れない)。全部消せたら行を消す。夜間ジョブが残りを処理する。
-- was_archiving: アーカイブ中に消された。Drive への写しが後からできうるので、確保が切れる時刻まで行を残して名前で探す。
CREATE TABLE video_purges (
  video_id TEXT PRIMARY KEY,
  r2_key TEXT,
  r2_upload_id TEXT,
  drive_file_id TEXT,
  was_archiving INTEGER NOT NULL DEFAULT 0,
  archive_attempted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
-- archive_attempted: アーカイブを 1 度でも始めた動画(失敗して ready に戻った後でも Drive に写しが残りうる)。
-- 削除待ちの行へ写し、Drive が使えないときにこの印が無い行だけを消してよい、という判断に使う。
ALTER TABLE videos ADD COLUMN archive_attempted INTEGER NOT NULL DEFAULT 0;
-- 既存の動画は試みたかどうか分からないので、可能性があるものには印を付ける(安全側)。
UPDATE videos SET archive_attempted = 1 WHERE status NOT IN ('uploading', 'failed');

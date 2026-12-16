-- 011_videos_archiving_started.sql — アーカイブの確保時刻。archiving のまま止まった行(クラッシュ・再起動)を、一定時間後に拾い直すため。
ALTER TABLE videos ADD COLUMN archiving_started_at INTEGER;

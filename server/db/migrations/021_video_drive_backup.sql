-- 021_video_drive_backup.sql — 部の Google Drive への自動バックアップ。アップロードが終わった動画を、部の共有フォルダに無ければ写す。
-- drive_backup: NULL = まだ / 'copied' = サーバが写した(drive_file_id がその写し) / 'present' = 部員が入れた同じ動画がもうあった。
-- 'present' のとき drive_file_id は入れない(部員のファイルなので、アプリの削除で消してはいけない)。
ALTER TABLE videos ADD COLUMN drive_backup TEXT CHECK (drive_backup IN ('copied', 'present'));
ALTER TABLE videos ADD COLUMN drive_backup_at INTEGER;
-- 写している最中の確保時刻(2 つの実行が同じ動画を二重に写さない。止まったら一定時間後に拾い直す)。
ALTER TABLE videos ADD COLUMN drive_backup_started_at INTEGER;

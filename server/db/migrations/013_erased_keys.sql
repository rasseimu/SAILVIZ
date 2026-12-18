-- 退会で消した反省・ロードマップの印。退会の前に開いた古い Web 画面の保存で戻さないために使う。
-- 名前や ID は残さず、SHA-256 だけを持つ(server/db/eraseUserData.js の erasedKey)。
CREATE TABLE erased_keys (
  key_hash TEXT PRIMARY KEY,
  erased_at INTEGER NOT NULL
);

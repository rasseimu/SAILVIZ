-- 誰が作ったか(アカウント)。消してよいのは作った本人だけ、の判定に使う(server/domain/policy.js の canDelete)。
-- author_user_id・owner_user_id は旧名簿の名前の一致でも付く(本人の証明にならない)ので、判定には使わない。
-- NULL = 分からない(Web で作った以前のデータ・旧データ・共有ログイン)。だれも消せない。
ALTER TABLE practice_days ADD COLUMN created_by_user_id TEXT;
ALTER TABLE rec_sessions ADD COLUMN created_by_user_id TEXT;
ALTER TABLE reflections ADD COLUMN created_by_user_id TEXT;
-- アプリから本人が作ったことが確かな行だけ埋める。
UPDATE rec_sessions SET created_by_user_id = owner_user_id WHERE owner_user_id IS NOT NULL AND legacy_owner_name IS NULL;
UPDATE reflections SET created_by_user_id = author_user_id
  WHERE author_user_id IS NOT NULL AND json_valid(body) AND json_extract(body, '$.authorUserId') = author_user_id;

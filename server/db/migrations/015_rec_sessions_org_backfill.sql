-- 練習日の器にある記録セッション(rec_sessions)の org_id を、器(practice_days)の org_id で埋める。
-- 旧 Web 版から取り込んだ練習日の軌跡と、Web の互換 API で既存の器に足した軌跡は org_id が NULL のまま入っていた。
-- アプリ向け API(練習日の一覧・取得・航跡、組織の練習)はセッションの org_id で組織メンバーを判定するので、
-- 所有者も NULL の旧セッションは公開範囲 'org' でも組織メンバーに見えなかった(互換 API は器の org_id で判定するので見える)。
-- 対象: org_id が NULL で、器が組織の器(org_id あり)のセッション。所有者・公開範囲・種別・legacy_name では絞らない
--       (互換 API で見えている範囲とそろえる。名簿照合で所有者が付いた旧行・Web で足した行も含める)。
-- 除外: レースの行(race_record_id あり。器はレース側で、練習日の組織とは限らない)、
--       器の無い行・存在しない器を指す行、個人の器(org_id NULL)の行、既に org_id がある行(別組織の値も変えない)。
UPDATE rec_sessions
   SET org_id = (SELECT pd.org_id FROM practice_days pd WHERE pd.id = rec_sessions.practice_day_id)
 WHERE org_id IS NULL
   AND race_record_id IS NULL
   AND practice_day_id IN (SELECT id FROM practice_days WHERE org_id IS NOT NULL);

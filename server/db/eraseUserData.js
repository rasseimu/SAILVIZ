// server/db/eraseUserData.js
// 退会した人のデータを DB から消す(設計書 v2 §4.3・プライバシーポリシー §4)。戻せない。
// トランザクションは張らない(呼び出し側 deleteMe の中で、アカウントの匿名化と一緒に確定・巻き戻しする)。
//  消す:   本人の記録(点列・チャンク・乗員)・レース記録・個人の練習日・反省(進捗とコメントも)・ロードマップ
//          016 の表: 大会の予定・レースへの参加(位置の点・ペナルティも)・本人が書いたコメント(018 の宛先の行も。本人が宛先の行も)・本人が作った共有と許可・
//          本人への許可・本人が共有した動画。消える記録と個人の練習日につくコメント・共有(と許可)も消す。
//          019 の表: 本人の参加の、区切ったレースの結果と前に付けていた記録。
//          020: 本人のレースの運営の登録と公開 ID。
//          022: 練習日ごとの目標・個人のカレンダーの予定。023: 消す目標・反省に付いた、ほかの人のコメント(DB のトリガーが消す)。
//          017 の表: ブロック(本人がブロックした行と、本人がブロックされた行)。
//  戻す:   旧名簿の名前で本人に結び付いた部の旧データ(結び付ける前の持ち主なしへ)。名前の一致は本人の証明にならず、
//          他人の名前に変えて退会すればその人の記録を消せてしまうので、名前だけを根拠には消さない。
//  名前を外す: 他人の記録の乗員欄、他人の反省に書いた本人のコメント
//  残す:   練習動画・写真(videosRepo・photosRepo の releaseUploader が投稿者を外す)・瞬間コメント(名前は users から引くので匿名で出る)
//          組織のカレンダーの予定(022。入れた人 created_by_user_id だけ外す)
//          レース(作った人 created_by_user_id だけ外す)・通報(通報した人 reporter_user_id だけ外す)
//          他人のレース参加が指していた、消える記録(session_id だけ外す。参加そのものは他人のもの)
import { createHash } from 'node:crypto';

export const DELETED_NAME = '（退会済み）';

// 消したものの印(erased_keys。013)。名前・ID をそのまま残さないようハッシュにする。
export const erasedKey = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// 戻り値: 記録が消えた組織の練習日 [{ orgId, date }](動画の撮影対象の判定し直し用)。
export function eraseUserData(db, { userId, now }) {
  const days = new Set(); // 中身が変わった練習日(rev を上げる)

  const mark = db.prepare('INSERT INTO erased_keys (key_hash, erased_at) VALUES (?, ?) ON CONFLICT(key_hash) DO UPDATE SET erased_at = excluded.erased_at');

  // ---- 旧名簿の名前で結び付いた部の旧データを持ち主なしに戻す ----
  // 見分け方: 記録と反省は、本人が作った行だけ created_by_user_id が本人(014)。
  // ロードマップは、本人がアプリで書いた行(appRepo.putMyRoadmap)だけ id が rm_ + 16 進 12 桁。
  db.prepare('UPDATE rec_sessions SET owner_user_id = NULL WHERE owner_user_id = ?1 AND created_by_user_id IS NOT ?1').run(userId);
  db.prepare('UPDATE reflections SET author_user_id = NULL WHERE author_user_id = ?1 AND created_by_user_id IS NOT ?1').run(userId);
  for (const r of db.prepare('SELECT id FROM roadmaps WHERE user_id = ?').all(userId)) {
    if (!/^rm_[0-9a-f]{12}$/.test(r.id)) db.prepare('UPDATE roadmaps SET user_id = NULL WHERE id = ?').run(r.id);
  }

  // ---- 記録 ----
  const sessions = db.prepare('SELECT id, practice_day_id, org_id FROM rec_sessions WHERE owner_user_id = ?').all(userId);
  const personalDays = db.prepare('SELECT id FROM practice_days WHERE org_id IS NULL AND owner_user_id = ?').all(userId).map((r) => r.id);
  for (const pd of personalDays) {
    for (const s of db.prepare('SELECT id, practice_day_id, org_id FROM rec_sessions WHERE practice_day_id = ?').all(pd)) {
      if (!sessions.some((x) => x.id === s.id)) sessions.push(s);
    }
  }
  const gone = new Set(sessions.map((s) => s.id));
  const retarget = new Map();
  for (const s of sessions) {
    for (const t of ['chunks', 'tracks', 'session_crew']) db.prepare(`DELETE FROM ${t} WHERE session_id = ?`).run(s.id);
    db.prepare('DELETE FROM rec_sessions WHERE id = ?').run(s.id);
    if (!s.practice_day_id) continue;
    days.add(s.practice_day_id);
    // 保存済みのサマリは艇ごとの GPS の集計なので一緒に消す(画面が残りの軌跡から作り直す)。
    db.prepare("UPDATE practice_days SET web_state = json_remove(web_state, '$.daySummary') WHERE id = ? AND json_valid(web_state)").run(s.practice_day_id);
    const date = db.prepare('SELECT date FROM practice_days WHERE id = ?').get(s.practice_day_id)?.date;
    if (s.org_id && date) retarget.set(`${s.org_id}|${date}`, { orgId: s.org_id, date });
  }
  db.prepare('DELETE FROM race_records WHERE owner_user_id = ?').run(userId);

  // ---- 016 の表(大会・参加・コメント・共有・通報)と 017 のブロック。消える記録(gone)・個人の練習日(personalDays)を指すものも消す ----
  db.prepare('DELETE FROM user_events WHERE user_id = ?').run(userId);
  // 022: 練習日ごとの目標と個人のカレンダーは消す。組織のカレンダーに入れた予定は残して、入れた人だけ外す。
  db.prepare('DELETE FROM practice_goals WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM calendar_days WHERE owner_user_id = ?').run(userId);
  db.prepare('UPDATE calendar_days SET created_by_user_id = NULL WHERE created_by_user_id = ?').run(userId);
  // レースへの参加は、位置の点・ペナルティごと(entry_id がキー)。他人の参加が消える記録を指していたら、その指しだけ外す。
  for (const t of ['race_live_points', 'race_penalties', 'race_round_results', 'race_entry_past_sessions']) {
    db.prepare(`DELETE FROM ${t} WHERE entry_id IN (SELECT id FROM race_entries WHERE user_id = ?)`).run(userId);
  }
  db.prepare('DELETE FROM race_entries WHERE user_id = ?').run(userId);
  for (const sid of gone) {
    db.prepare('UPDATE race_entries SET session_id = NULL WHERE session_id = ?').run(sid);
    db.prepare('DELETE FROM race_entry_past_sessions WHERE session_id = ?').run(sid);
  }
  db.prepare('DELETE FROM race_videos WHERE shared_by_user_id = ?').run(userId);
  // コメント: 本人が書いたもの(どこへでも)と、消える記録・個人の練習日につくもの(書いた人が誰でも)。消したコメントの宛先は DB のトリガー(018)が消す。
  // ほかの人のコメントに残る、本人が宛先の行も消す。
  db.prepare('DELETE FROM comment_mentions WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM comments WHERE author_user_id = ?').run(userId);
  for (const sid of gone) db.prepare("DELETE FROM comments WHERE target_type = 'session' AND target_id = ?").run(sid);
  for (const pd of personalDays) db.prepare("DELETE FROM comments WHERE target_type = 'day' AND target_id = ?").run(pd);
  // 共有: 本人が作ったもの・個人の練習日のもの(許可も)と、本人への許可。
  for (const pd of personalDays) {
    db.prepare('DELETE FROM practice_share_grants WHERE share_id IN (SELECT id FROM practice_shares WHERE practice_day_id = ?)').run(pd);
    db.prepare('DELETE FROM practice_shares WHERE practice_day_id = ?').run(pd);
  }
  db.prepare('DELETE FROM practice_share_grants WHERE share_id IN (SELECT id FROM practice_shares WHERE created_by_user_id = ?)').run(userId);
  db.prepare('DELETE FROM practice_shares WHERE created_by_user_id = ?').run(userId);
  db.prepare('DELETE FROM practice_share_grants WHERE user_id = ?').run(userId);
  // レースの運営の登録と、運営を足すための公開 ID(020)。
  db.prepare('DELETE FROM race_committee WHERE user_id = ?').run(userId);
  db.prepare('UPDATE users SET public_id = NULL WHERE id = ?').run(userId);
  // レースは残して作った人を外す。通報は残して通報した人を外す。
  db.prepare('UPDATE races SET created_by_user_id = NULL WHERE created_by_user_id = ?').run(userId);
  db.prepare('UPDATE reports SET reporter_user_id = NULL WHERE reporter_user_id = ?').run(userId);
  // ブロック(017): した行もされた行も消す(相手の画面からも、この人を隠す印が残らない)。
  db.prepare('DELETE FROM user_blocks WHERE blocker_user_id = ?1 OR blocked_user_id = ?1').run(userId);

  // 消えた記録を指す動画の撮影対象・撮影艇を外す(手で決めた対象も、指す先が無いので自動に戻す)。
  if (gone.size) {
    const upd = db.prepare(`UPDATE videos SET target_session_id = ?, target_confidence = ?, target_source = ?,
      filmed_from_session_id = ?, also_in_shot = ? WHERE id = ?`);
    for (const v of db.prepare('SELECT * FROM videos').all()) {
      const also = JSON.parse(v.also_in_shot || '[]');
      const target = gone.has(v.target_session_id);
      const filmed = gone.has(v.filmed_from_session_id);
      if (!target && !filmed && !also.some((id) => gone.has(id))) continue;
      upd.run(
        target ? null : v.target_session_id, target ? 'none' : v.target_confidence, target ? 'auto' : v.target_source,
        filmed ? null : v.filmed_from_session_id, JSON.stringify(also.filter((id) => !gone.has(id))), v.id,
      );
    }
  }

  // ---- 他人の記録の乗員欄 ----
  for (const r of db.prepare(`SELECT DISTINCT rs.practice_day_id AS pd FROM session_crew c JOIN rec_sessions rs ON rs.id = c.session_id
    WHERE c.user_id = ?`).all(userId)) if (r.pd) days.add(r.pd);
  db.prepare('UPDATE session_crew SET user_id = NULL, name = ? WHERE user_id = ?').run(DELETED_NAME, userId);

  // ---- 反省 ----
  const refl = db.prepare('SELECT id, practice_day_id, body FROM reflections WHERE author_user_id = ?').all(userId);
  for (const pd of personalDays) refl.push(...db.prepare('SELECT id, practice_day_id, body FROM reflections WHERE practice_day_id = ?').all(pd));
  const bodyIds = new Set();
  for (const r of refl) {
    db.prepare('DELETE FROM reflections WHERE id = ?').run(r.id);
    if (r.practice_day_id) days.add(r.practice_day_id);
    try { const id = JSON.parse(r.body)?.id; if (id != null) bodyIds.add(String(id)); } catch { /* 本文が壊れていれば ID は無い */ }
  }
  // 進捗・コメントは反省 ID がキー。同じ ID の別の行(旧データの重複)が残るなら消さない。
  for (const id of bodyIds) {
    if (db.prepare("SELECT 1 FROM reflections WHERE json_valid(body) AND json_extract(body, '$.id') = ?").get(id)) continue;
    mark.run(erasedKey('reflection', id), now);
    db.prepare('DELETE FROM reflection_progress WHERE reflection_id = ?').run(id);
    db.prepare('DELETE FROM reflection_comments WHERE reflection_id = ?').run(id);
  }

  // ---- 他人の反省に書いたコメント(本文は残し、保存してある名前だけ外す) ----
  // byUserId は Web で書いた人の印(compatAccess.js)。書いた人が名簿から選んだ名前も一緒に外す。
  for (const c of db.prepare(`SELECT id, extra FROM reflection_comments
    WHERE author_user_id = ?1 OR (json_valid(extra) AND json_extract(extra, '$.byUserId') = ?1)`).all(userId)) {
    let extra = {};
    try { extra = JSON.parse(c.extra) ?? {}; } catch { /* 壊れた extra は作り直す */ }
    const { byUserId, ...rest } = extra;
    db.prepare('UPDATE reflection_comments SET extra = ? WHERE id = ?').run(JSON.stringify(rest.ai ? rest : { ...rest, author: DELETED_NAME }), c.id);
  }

  // ---- ロードマップ ----
  for (const r of db.prepare('SELECT org_id, legacy_name FROM roadmaps WHERE user_id = ?').all(userId)) {
    mark.run(erasedKey('roadmap', r.org_id ?? null, r.legacy_name ?? null), now);
  }
  db.prepare('DELETE FROM roadmaps WHERE user_id = ?').run(userId);

  for (const pd of personalDays) { db.prepare('DELETE FROM practice_days WHERE id = ?').run(pd); days.delete(pd); }
  for (const pd of days) db.prepare('UPDATE practice_days SET rev = rev + 1, updated_at = ? WHERE id = ?').run(now, pd);

  // Web で本人が作って残るもの(ほかの人の分もまとめて書ける)は、作った人の印だけ外す。
  for (const t of ['practice_days', 'rec_sessions', 'reflections']) {
    db.prepare(`UPDATE ${t} SET created_by_user_id = NULL WHERE created_by_user_id = ?`).run(userId);
  }

  // 確認メールの行に残る新しいアドレス。
  db.prepare('UPDATE email_tokens SET new_email = NULL WHERE user_id = ?').run(userId);
  return [...retarget.values()];
}

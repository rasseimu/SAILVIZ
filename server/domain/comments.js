// server/domain/comments.js
// コメント・通報の入力検証と、練習日・記録・動画を主体が読めるかの判定(純関数。DB・HTTP・時刻に触れない)。016。
// 検証の戻り値は { ok:true, value } または { ok:false, message }(domain/goals.js と同じ形)。
//  - POST /api/comments の targetType・targetId・positionMs・tag・text(text は旧動画コメントと同じ validateCommentText)
//  - PATCH /api/comments/:id の text・tag
//  - POST /api/reports の targetType・targetId・reason
//
// 「この主体はこの練習日・記録・動画を読めるか」は readableInDay の 1 か所で決める。練習日 API(routes/practiceDays.js)・
// コメント(routes/comments.js)・通報(routes/reports.js)は、practiceAccess.js を通してここを呼ぶ(規則を複製しない)。
// 共有リンクで読める人(Task 4)は、ここに足す。
//   記録(session)  policy.canRead(本人・乗員・公開範囲)に従う。確定した記録だけ。
//   反省           policy.canRead に従う。
//   練習日          見える中身が 1 つでもあるか、組織の部員、または組織なしの器の持ち主。
//   練習日のコメント  組織の練習日は組織の部員だけ、個人の練習日は持ち主だけ(readableInDay の dayComments)。
//   動画            その動画の組織の部員(ログインアカウント)だけ。アップロード中・失敗は出さない。
import { canRead, isMemberOfOrg } from './policy.js';
import { validateCommentText, validPositionMs } from './videoComments.js';

export const COMMENT_TARGET_TYPES = ['day', 'session', 'video'];
export const COMMENT_TAGS = ['good', 'issue'];
export const REPORT_TARGET_TYPES = ['race', 'video', 'comment'];
export const REPORT_REASON_MAX = 500;
export const TARGET_ID_MAX = 200;

const bad = (message) => ({ ok: false, message });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const validId = (v) => typeof v === 'string' && v.length >= 1 && v.length <= TARGET_ID_MAX;
const isUser = (s) => !!s && s.kind === 'user' && s.userId != null && !s.orgForbidden;

// ---- 入力の検証 ----

// POST /api/comments。positionMs は動画だけ必須(0〜24 時間の整数 ms)。動画以外に付けたら不可(null は付けなかったことにする)。
export function validateCommentCreate(body) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  if (!COMMENT_TARGET_TYPES.includes(body.targetType)) return bad(`targetType は ${COMMENT_TARGET_TYPES.join('・')} のどれかにしてください`);
  if (!validId(body.targetId)) return bad(`targetId は 1〜${TARGET_ID_MAX} 字の文字列にしてください`);
  let positionMs = null;
  if (body.targetType === 'video') {
    if (!validPositionMs(body.positionMs)) return bad('動画のコメントには positionMs(0 以上 24 時間以内の整数 ms)が必要です');
    positionMs = body.positionMs;
  } else if (body.positionMs !== undefined && body.positionMs !== null) {
    return bad('positionMs は動画のコメントだけに付けられます');
  }
  let tag = null;
  if (body.tag !== undefined && body.tag !== null) {
    if (!COMMENT_TAGS.includes(body.tag)) return bad(`tag は ${COMMENT_TAGS.join('・')} か null にしてください`);
    tag = body.tag;
  }
  const t = validateCommentText(body.text);
  if (t) return bad(t);
  return { ok: true, value: { targetType: body.targetType, targetId: body.targetId, positionMs, tag, text: body.text } };
}

// PATCH /api/comments/:id。送ったキーだけ検証する(tag は null で消せる)。空の更新は不可。位置は変えられない。
export function validateCommentPatch(body) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  const value = {};
  if (body.text !== undefined) {
    const t = validateCommentText(body.text);
    if (t) return bad(t);
    value.text = body.text;
  }
  if (body.tag !== undefined) {
    if (body.tag !== null && !COMMENT_TAGS.includes(body.tag)) return bad(`tag は ${COMMENT_TAGS.join('・')} か null にしてください`);
    value.tag = body.tag;
  }
  if (!Object.keys(value).length) return bad('更新する項目がありません');
  return { ok: true, value };
}

// POST /api/reports。理由は 1〜500 字(空白だけは不可)。
export function validateReport(body) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  if (!REPORT_TARGET_TYPES.includes(body.targetType)) return bad(`targetType は ${REPORT_TARGET_TYPES.join('・')} のどれかにしてください`);
  if (!validId(body.targetId)) return bad(`targetId は 1〜${TARGET_ID_MAX} 字の文字列にしてください`);
  if (typeof body.reason !== 'string' || body.reason.length < 1 || body.reason.length > REPORT_REASON_MAX || !body.reason.trim()) {
    return bad(`reason は 1〜${REPORT_REASON_MAX} 字(空白だけは不可)にしてください`);
  }
  return { ok: true, value: { targetType: body.targetType, targetId: body.targetId, reason: body.reason } };
}

// ---- 書いた人の権限 ----
// コメントは repo の形 { authorUserId, orgId, ... }。

// 書き換えは書いた本人だけ(管理者も他人のコメントは直さない)。
export function canEditComment(subject, comment) {
  return !!comment && isUser(subject) && comment.authorUserId === subject.userId;
}

// 消せるのは、本人か、コメントの組織の管理者(isOrgAdmin は呼び出し側が組織の管理者名簿で調べる)。組織なしのコメントは本人だけ。
export function canDeleteComment(subject, comment, { isOrgAdmin = false } = {}) {
  return canEditComment(subject, comment) || (!!comment && isUser(subject) && !!isOrgAdmin);
}

// ---- 読めるか(練習日・記録・動画) ----

// 動画: その動画の組織の部員(ログインアカウント。共有ログインは不可)だけ。作りかけ(uploading)と失敗(failed)は出さない。
// video は videosRepo の形 { orgId, status }。
export function canReadVideo(subject, video) {
  return !!video && isUser(subject) && video.status !== 'uploading' && video.status !== 'failed' && isMemberOfOrg(subject, video.orgId);
}

// 記録: policy.canRead に従い、確定した記録だけ。part は { row: rec_sessions の行, target: policy の対象 }。
export function canReadSession(subject, part) {
  return !!part && part.row.status === 'finalized' && canRead(subject, part.target);
}

// 練習日 1 つについて、主体に見える中身。見えなければ null。
//   parts = { day: practice_days の行 | null, sessions: [{row, target}], reflections: [{row, target}], videos: [videosRepo の行] }
//   day が null(練習日に属さない記録。レースなど)のときは、記録の可読だけを見る。
// 戻り値 { day, sessions: [行], reflections: [行], videos: [行], dayComments: boolean }。
// 器そのものは公開範囲を持たない: 見える中身が 1 つでもあれば見える。中身が無くても、器の組織の部員と、組織なしの器の持ち主には見える。
// dayComments は、その練習日に付けた「練習日のコメント」(targetType 'day')を読み書きできるか。
//   組織の練習日は、その組織の部員だけ(公開の記録があって練習日が見えるだけの外の人には、チーム内の話は見せない)。
//   個人の練習日は持ち主だけ。記録・動画のコメントは、ここでなく記録・動画そのものの読める範囲に従う。
//   共有リンクで読める人(Task 4)を足すのもここ。
export function readableInDay(subject, { day = null, sessions = [], reflections = [], videos = [] }) {
  const seenSessions = sessions.filter((p) => canReadSession(subject, p));
  const seenReflections = reflections.filter((p) => canRead(subject, p.target));
  if (!day) {
    return seenSessions.length ? { day: null, sessions: seenSessions.map((p) => p.row), reflections: [], videos: [], dayComments: false } : null;
  }
  const ownDay = isUser(subject) && day.org_id == null && day.owner_user_id === subject.userId;
  const member = isMemberOfOrg(subject, day.org_id);
  if (!seenSessions.length && !seenReflections.length && !member && !ownDay) return null;
  return {
    day,
    sessions: seenSessions.map((p) => p.row),
    reflections: seenReflections.map((p) => p.row),
    videos: videos.filter((v) => canReadVideo(subject, v)),
    dayComments: isUser(subject) && (member || ownDay), // ログインアカウントだけ(共有ログインはコメントを使えない)
  };
}

// レースを読めるか(通報の対象の確認用の暫定。Task 3 のレースの規則で置き換える)。
// 全体公開はログインした全員、組織限定はその組織の部員。知らない公開範囲は拒否。race は { visibility, orgId }。
export function canReadRace(subject, race) {
  if (!race || !isUser(subject)) return false;
  if (race.visibility === 'public') return true;
  return race.visibility === 'org' && isMemberOfOrg(subject, race.orgId);
}

// ---- 練習日の一覧の件数 ----

// 読める記録(rec_sessions の行)の艇番の種類数。空の艇番(伴走艇)は数えない。
export function boatCount(sessionRows) {
  const nos = new Set();
  for (const s of sessionRows) {
    const no = typeof s.boat_no === 'string' ? s.boat_no.trim() : '';
    if (no) nos.add(no);
  }
  return nos.size;
}

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const round6 = (n) => Math.round(n * 1e6) / 1e6;

// 航跡の範囲({ minLat, maxLat, minLon, maxLon }。tracks.bounds)の外枠の中心 { lat, lon }。壊れた範囲は無視し、無ければ null。
export function venueCenter(boundsList) {
  let minLat = Infinity; let maxLat = -Infinity; let minLon = Infinity; let maxLon = -Infinity;
  let any = false;
  for (const b of boundsList) {
    if (!b || !finite(b.minLat) || !finite(b.maxLat) || !finite(b.minLon) || !finite(b.maxLon)) continue;
    any = true;
    minLat = Math.min(minLat, b.minLat); maxLat = Math.max(maxLat, b.maxLat);
    minLon = Math.min(minLon, b.minLon); maxLon = Math.max(maxLon, b.maxLon);
  }
  return any ? { lat: round6((minLat + maxLat) / 2), lon: round6((minLon + maxLon) / 2) } : null;
}

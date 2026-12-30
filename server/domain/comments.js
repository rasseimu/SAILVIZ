// server/domain/comments.js
// コメント・通報の入力検証と、練習日・記録・動画を主体が読めるかの判定(純関数。DB・HTTP・時刻に触れない)。016。
// 検証の戻り値は { ok:true, value } または { ok:false, message }(domain/goals.js と同じ形)。
//  - POST /api/comments の targetType・targetId・positionMs・tag・text(text は旧動画コメントと同じ validateCommentText)・atMs・attributes・mentions
//  - PATCH /api/comments/:id の text・tag・attributes・mentions
//  - POST /api/reports の targetType・targetId・reason
//
// 「この主体はこの練習日・記録・動画を読めるか」は readableInDay の 1 か所で決める。練習日 API(routes/practiceDays.js)・
// コメント(routes/comments.js)・通報(routes/reports.js)は、practiceAccess.js を通してここを呼ぶ(規則を複製しない)。
// 共有リンクで読める人は別の規則(readableViaShare。同じファイルの下。共有された練習 /api/shared-practice だけに効く)。
//   記録(session)  policy.canRead(本人・乗員・公開範囲)に従う。確定した記録だけ。
//   反省           policy.canRead に従う。
//   練習日          見える中身が 1 つでもあるか、組織の部員、または組織なしの器の持ち主。
//   練習日のコメント  組織の練習日は組織の部員だけ、個人の練習日は持ち主だけ(readableInDay の dayComments)。
//   動画            その動画の組織の部員(ログインアカウント)だけ。アップロード中・失敗は出さない。
//   note(反省ページの反省。018) 書いた本人だけ(canReadNote)。部員に見せる印(023)のある反省・目標と、それへの返信は domain/progressBoard.js。
import { canRead, isMemberOfOrg } from './policy.js';
import { validateCommentText, validPositionMs } from './videoComments.js';
import { isYmd } from './goals.js';

export const COMMENT_TARGET_TYPES = ['day', 'session', 'video', 'note', 'goal', 'comment'];
export const COMMENT_ATTRIBUTES = ['rig', 'start', 'upwind', 'reach', 'downwind', 'tactics']; // 保存と応答はこの順
export const MENTIONS_MAX = 20;
export const COMMENT_TAGS = ['good', 'issue'];
export const REPORT_TARGET_TYPES = ['race', 'video', 'comment', 'photo'];
export const REPORT_REASON_MAX = 500;
export const TARGET_ID_MAX = 200;

const bad = (message) => ({ ok: false, message });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const validId = (v) => typeof v === 'string' && v.length >= 1 && v.length <= TARGET_ID_MAX;
const isUser = (s) => !!s && s.kind === 'user' && s.userId != null && !s.orgForbidden;

// ---- 入力の検証 ----

// 属性を、重複を除いて決まった順にする(知らない値は落とす。検証は validAttributes)。
export const orderedAttributes = (list) => COMMENT_ATTRIBUTES.filter((a) => list.includes(a));
const validAttributes = (v) => Array.isArray(v) && v.every((a) => COMMENT_ATTRIBUTES.includes(a));
const ATTRIBUTES_MESSAGE = `attributes は ${COMMENT_ATTRIBUTES.join('・')} の配列にしてください`;
const MENTIONS_MESSAGE = `mentions は userId の配列(${MENTIONS_MAX} 人まで)にしてください`;
// mentions の配列 → 重複を除いた userId の配列。形が違う・多すぎるなら null。
const mentionIds = (v) => {
  if (!Array.isArray(v) || !v.every(validId)) return null;
  const ids = [...new Set(v)];
  return ids.length <= MENTIONS_MAX ? ids : null;
};
const absent = (v) => v === undefined || v === null;

// POST /api/comments。positionMs は動画だけ必須(0〜24 時間の整数 ms)。動画以外に付けたら不可(null は付けなかったことにする)。
// atMs(海上の時刻。0 以上の整数 ms)は day・session だけ。attributes・mentions は任意。
// practiceDate(どの日の練習の反省か。022)は note だけ。無ければ書いた日の反省として扱う。
// orgId(この組織の部員に見せる。023)は note だけ。無ければ本人だけ。戻り値では shareOrgId。
// note(反省ページの反省)は、対象が書いた本人(userId)。targetId は省ける(付けるなら本人の ID だけ)。mentions・positionMs・tag は付けられない。
export function validateCommentCreate(body, { userId = null } = {}) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  const { targetType } = body;
  if (!COMMENT_TARGET_TYPES.includes(targetType)) return bad(`targetType は ${COMMENT_TARGET_TYPES.join('・')} のどれかにしてください`);
  const note = targetType === 'note';
  const reply = targetType === 'goal' || targetType === 'comment'; // 目標へのコメント・反省への返信(023)
  let targetId = body.targetId;
  if (note) {
    if (!absent(targetId) && targetId !== userId) return bad('note の targetId は省くか、自分の ID にしてください');
    targetId = userId;
  } else if (!validId(targetId)) return bad(`targetId は 1〜${TARGET_ID_MAX} 字の文字列にしてください`);
  let positionMs = null;
  if (targetType === 'video') {
    if (!validPositionMs(body.positionMs)) return bad('動画のコメントには positionMs(0 以上 24 時間以内の整数 ms)が必要です');
    positionMs = body.positionMs;
  } else if (!absent(body.positionMs)) {
    return bad('positionMs は動画のコメントだけに付けられます');
  }
  let tag = null;
  if (!absent(body.tag)) {
    if (note) return bad('note に tag は付けられません');
    if (!COMMENT_TAGS.includes(body.tag)) return bad(`tag は ${COMMENT_TAGS.join('・')} か null にしてください`);
    tag = body.tag;
  }
  const t = validateCommentText(body.text);
  if (t) return bad(t);
  let atMs = null;
  if (!absent(body.atMs)) { // 目標・返信にも付けられない
    if (targetType !== 'day' && targetType !== 'session') return bad('atMs は練習日・記録のコメントだけに付けられます');
    if (!Number.isSafeInteger(body.atMs) || body.atMs < 0) return bad('atMs は 0 以上の整数 ms にしてください');
    atMs = body.atMs;
  }
  let attributes = [];
  if (!absent(body.attributes)) {
    if (!validAttributes(body.attributes)) return bad(ATTRIBUTES_MESSAGE);
    attributes = orderedAttributes(body.attributes);
  }
  let mentions = [];
  if (!absent(body.mentions)) {
    mentions = mentionIds(body.mentions);
    if (!mentions) return bad(MENTIONS_MESSAGE);
    if ((note || reply) && mentions.length) return bad(`${targetType} に mentions は付けられません`);
  }
  if (reply && tag) return bad(`${targetType} に tag は付けられません`);
  const day = {};
  if (!absent(body.orgId)) {
    if (!note) return bad('orgId は note だけに付けられます');
    if (!validId(body.orgId)) return bad('orgId は組織の ID にしてください');
    day.shareOrgId = body.orgId;
  }
  if (!absent(body.practiceDate)) {
    if (!note) return bad('practiceDate は note だけに付けられます');
    if (!isYmd(body.practiceDate)) return bad('practiceDate は YYYY-MM-DD の日付にしてください');
    day.practiceDate = body.practiceDate;
  }
  return { ok: true, value: { targetType, targetId, positionMs, tag, text: body.text, atMs, attributes, mentions, ...day } };
}

// PATCH /api/comments/:id。送ったキーだけ検証する(tag は null で消せる。attributes・mentions は空の配列で消せる)。空の更新は不可。位置は変えられない。
// targetType が note のコメントには、tag と mentions(空でないもの)を付けられない。
export function validateCommentPatch(body, { targetType = null } = {}) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  const note = targetType === 'note';
  const reply = targetType === 'goal' || targetType === 'comment';
  const value = {};
  if (body.text !== undefined) {
    const t = validateCommentText(body.text);
    if (t) return bad(t);
    value.text = body.text;
  }
  if (body.tag !== undefined) {
    if (note && body.tag !== null) return bad('note に tag は付けられません');
    if (body.tag !== null && !COMMENT_TAGS.includes(body.tag)) return bad(`tag は ${COMMENT_TAGS.join('・')} か null にしてください`);
    value.tag = body.tag;
  }
  if (body.attributes !== undefined) {
    if (!validAttributes(body.attributes)) return bad(ATTRIBUTES_MESSAGE);
    value.attributes = orderedAttributes(body.attributes);
  }
  if (body.mentions !== undefined) {
    const ids = mentionIds(body.mentions);
    if (!ids) return bad(MENTIONS_MESSAGE);
    if (note && ids.length) return bad('note に mentions は付けられません');
    value.mentions = ids;
  }
  if (reply && (value.tag || value.mentions?.length)) return bad(`${targetType} で直せるのは text・attributes だけです`);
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

// note(反省ページの反省。対象は書いた本人): 本人だけ。組織の管理者にも読めない。
export function canReadNote(subject, ownerUserId) {
  return isUser(subject) && subject.userId === ownerUserId;
}

// 動画: その動画の組織の部員(ログインアカウント。共有ログインは不可)だけ。作りかけ(uploading)と失敗(failed)は出さない。
// video は videosRepo の形 { orgId, status }。
export function canReadVideo(subject, video) {
  return !!video && isUser(subject) && video.status !== 'uploading' && video.status !== 'failed' && isMemberOfOrg(subject, video.orgId);
}

// 写真(photosRepo の形 { orgId, status }): 動画と同じ規則。
export const canReadPhoto = canReadVideo;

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

// ---- 共有リンクで読める人(練習日の共有。016 の practice_shares) ----
// 共有された練習(/api/shared-practice。routes/shares.js)専用の、readableInDay とは別の規則。リンクを開いた人は、通常の練習日 API・
// コメント・通報・記録 API では何も読めるようにならない(それらは readableInDay のまま)。共有では、決められた中身だけを見せる。
//   share   = { id, practiceDayId, createdByUserId, scope: team|own, permission: view|comment, revokedAt }(sharesRepo の形)
//   creator = { active: 退会していない, isMember: 練習日の組織の部員, isAdmin: 練習日の組織の管理者 }(呼び出し側が名簿で調べる)

const PLAYABLE_VIDEO = ['ready', 'archiving', 'archived']; // 再生できる動画(レースに共有した動画と同じ)

// 練習日 day の共有リンクを subject が作るときの scope。作れなければ null。
//   組織の練習日: その組織の部員だけ。管理者は team、ほかの部員は own。個人の練習日: 持ち主だけ(own)。
export function shareScopeFor(subject, day, { isOrgAdmin = false } = {}) {
  if (!day || !isUser(subject)) return null;
  if (day.org_id == null) return day.owner_user_id === subject.userId ? 'own' : null;
  if (!isMemberOfOrg(subject, day.org_id)) return null;
  return isOrgAdmin ? 'team' : 'own';
}

// そのリンクが今も効くか(作った人が、リンクの約束を今も守れるか)。停止(revokedAt)は見ない(停止しても、もう開いた人は読み続ける。新しく開けるかは呼び出し側が revokedAt を見る)。
//   作った人が退会・退部したら、開いた人にも読めない。team は、作った人が今も管理者のときだけ。個人の練習日は持ち主が作った own だけ。
export function shareUsable(share, day, creator) {
  if (!share || !day || !creator?.active) return false;
  if (day.org_id == null) return share.scope === 'own' && day.owner_user_id === share.createdByUserId;
  if (!creator.isMember) return false;
  if (share.scope === 'own') return true;
  return share.scope === 'team' && !!creator.isAdmin;
}

// 共有リンクで subject が読める中身。読めなければ null。parts は practiceAccess.partsOfDay の形(読める・読めないの絞り込み前)。
//   grant   subject がこのリンクを開いて許可を持っているか。
//   team    org・public の確定した記録と、その日の再生できる動画すべて(private の記録は出さない)。
//   own     作った人が持ち主の確定した記録(private も。自分の日を共有するので)と、作った人が上げた動画だけ。
// 戻り値 { day, scope, permission, sessions: [行], videos: [行], canComment, dayCommentAuthorIds }。反省は出さない。
// 練習日のコメントは開いた人に読める(書けるかは canComment)が、own では、作った人と読んでいる本人が書いた分だけ(dayCommentAuthorIds。
// null は絞らない)。部員が 1 人で作れるリンクから、ほかの部員のチーム内の話を外へ出さないため。通常の API で練習日のコメントを
// 読める人(組織の部員・個人の練習日の持ち主)と team は、全部。
export function readableViaShare(subject, share, parts, { grant = false, creator = null } = {}) {
  if (!isUser(subject) || !grant || !share || !parts?.day || parts.day.id !== share.practiceDayId) return null;
  if (!shareUsable(share, parts.day, creator)) return null;
  const finalized = (parts.sessions ?? []).map((p) => p.row).filter((r) => r.status === 'finalized');
  const playable = (parts.videos ?? []).filter((v) => PLAYABLE_VIDEO.includes(v.status));
  const team = share.scope === 'team';
  const allDayComments = team || !!readableInDay(subject, { day: parts.day })?.dayComments;
  return {
    day: parts.day,
    scope: share.scope,
    permission: share.permission,
    sessions: team ? finalized.filter((r) => r.visibility === 'org' || r.visibility === 'public') : finalized.filter((r) => r.owner_user_id === share.createdByUserId),
    videos: team ? playable : playable.filter((v) => v.uploaderUserId === share.createdByUserId),
    canComment: share.permission === 'comment',
    dayCommentAuthorIds: allDayComments ? null : [share.createdByUserId, subject.userId],
  };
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

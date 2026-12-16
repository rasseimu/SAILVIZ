// server/domain/videoDelete.js
// 練習動画を消してよい人の判定(純関数。DB・HTTP に触れない)。API の DELETE と一覧の canDelete が同じ規則を使う。
// 消せるのは、その動画の組織に所属している人のうち、アップロードした本人か、その組織の管理者(isOrgAdmin)。
// 共有ログイン(legacy)は消せない。状態(status)は問わない。
const isUser = (s) => !!s && s.kind === 'user' && s.userId != null && !s.orgForbidden;

export function canDeleteVideo(subject, video, { isOrgAdmin = false } = {}) {
  if (!video || !isUser(subject)) return false;
  if (!(subject.orgIds || []).includes(video.orgId)) return false;
  return video.uploaderUserId === subject.userId || !!isOrgAdmin;
}

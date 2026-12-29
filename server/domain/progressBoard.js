// server/domain/progressBoard.js
// 練習進捗(Web)の、部員に見せる目標・反省(note)・返信の規則(純関数)。023。
// 見せる印は org_id。印のある目標・反省は、書いた人が今もその組織の部員のあいだ、その組織の部員が読める。印が無ければ本人だけ。
import { isMemberOfOrg } from './policy.js';
import { isYmd } from './goals.js';

const isUser = (s) => !!s && s.kind === 'user' && s.userId != null && !s.orgForbidden;

// 本人か、同じ組織の部員(ログインアカウント)。ownerIsMember は、書いた人が今もその組織の部員か。
export function canReadShared(subject, { ownerUserId, orgId }, ownerIsMember) {
  if (!isUser(subject)) return false;
  if (subject.userId === ownerUserId) return true;
  return orgId != null && !!ownerIsMember && isMemberOfOrg(subject, orgId);
}

// 目標へのコメントの対象の ID「書いた人の ID:日付」。
export const goalTargetId = (userId, date) => `${userId}:${date}`;
export function parseGoalTargetId(id) {
  const m = /^(.+):(\d{4}-\d{2}-\d{2})$/.exec(typeof id === 'string' ? id : '');
  return m && isYmd(m[2]) ? { userId: m[1], date: m[2] } : null;
}

// 反省の一覧で、このコメントが誰のところに出るか。宛先があれば宛先の人、無ければ書いた人(アプリの反省タブと同じ)。
export const boardOwners = (c) => (c.mentions.length ? c.mentions : [c.authorUserId]);

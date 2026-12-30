// server/targetAccess.js
// 通報(routes/reports.js)とブロック(routes/blocks.js)が共有する、「対象(race・video・comment・photo)を主体が読めるか」の規則(1 か所)。
// 規則を複製しない: 通報できる対象とブロックを作れる対象は、いつも同じ。
//   レース: 全体公開はログインした全員、組織限定はその組織の部員とレースの運営(raceAccess.js。レース API と同じ規則)
//   動画: practiceAccess.js の読める規則、または、その動画を共有したレースのうち主体が読めるものがある(レースの動画は、レースを読める人なら誰でも見られる)
//   写真: その組織の部員(practiceAccess.js)
//   コメント: その対象を読めること。部員に見せた反省(note)は、その部員(practiceAccess.js の comment)
import { createRaceReadable } from './raceAccess.js';

// races が無いサーバ(テスト)では、レースは常に読めない。
export function createTargetReadable({ comments, access, races = null }) {
  const canRead = createRaceReadable(races);
  return (subject, { targetType, targetId }) => {
    if (targetType === 'race') return !!races && canRead(subject, races.get(targetId));
    if (targetType === 'video') return !!access.video(subject, targetId) || (!!races && races.racesOfVideo(targetId).some((r) => canRead(subject, r)));
    if (targetType === 'photo') return !!access.photo(subject, targetId);
    const c = comments.get(targetId);
    return !!access.comment(subject, c);
  };
}

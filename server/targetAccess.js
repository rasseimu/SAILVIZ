// server/targetAccess.js
// 通報(routes/reports.js)とブロック(routes/blocks.js)が共有する、「対象(race・video・comment)を主体が読めるか」の規則(1 か所)。
// 規則を複製しない: 通報できる対象とブロックを作れる対象は、いつも同じ。
//   レース: 全体公開はログインした全員、組織限定はその組織の部員(domain/race.js の canReadRace。レース API と同じ規則)
//   動画: practiceAccess.js の読める規則、または、その動画を共有したレースのうち主体が読めるものがある(レースの動画は、レースを読める人なら誰でも見られる)
//   コメント: その対象(practiceAccess.js)を読めること
import { canReadRace } from './domain/race.js';

// races が無いサーバ(テスト)では、レースは常に読めない。
export function createTargetReadable({ comments, access, races = null }) {
  return (subject, { targetType, targetId }) => {
    if (targetType === 'race') return !!races && canReadRace(subject, races.get(targetId));
    if (targetType === 'video') return !!access.video(subject, targetId) || (!!races && races.racesOfVideo(targetId).some((r) => canReadRace(subject, r)));
    const c = comments.get(targetId);
    return !!c && !!access.target(subject, c.targetType, c.targetId);
  };
}

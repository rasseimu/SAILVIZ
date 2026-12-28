// server/raceAccess.js
// 「主体がそのレースを読めるか」(domain/race.js の canReadRace に、レースの運営の登録(020)を足したもの)。
// レース API・通報とブロック・コメントのレース判定・反省の一覧が共有する 1 か所。
import { canReadRace } from './domain/race.js';

// races が無いサーバ(テスト)や、無いレース(null)は読めない。
export function createRaceReadable(races) {
  return (subject, race) => canReadRace(subject, race, {
    isCommittee: !!race && subject?.userId != null && !!races?.isCommittee?.(race.id, subject.userId),
  });
}

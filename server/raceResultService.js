// server/raceResultService.js
// レースの参加に付いた確定済みの記録から、フィニッシュ時刻と旋回(ペナルティ)を計算して保存する(016)。
// 呼ばれるのは次の 3 つ。
//   - 記録の finalize のあと(routes/sessions.js の onFinalized。その記録が参加に付いていれば)
//   - 参加に記録を付けたとき(PATCH /api/races/:id/entries/me の sessionId。確定済みの記録でも同じ計算をする。同じ記録の再送では呼ばない)
//   - レースの開始時刻・フィニッシュラインを直したとき(全参加を計算し直す)
// 計算そのものは domain/race.js の analyzeTrack(純関数)。保存は racesRepo.applyAnalysis
// (位置の点を消す・手入力のフィニッシュは上書きしない・自動のペナルティは作り直し、取り消し済みは復活させない)。
import { analyzeTrack, raceWindow } from './domain/race.js';
import { describeError } from './domain/errorLog.js';

export function createRaceResultService({ races, sessions, now = () => Date.now(), log = console.error }) {
  // 参加 1 件を計算し直す。記録が無い・まだ確定していないなら何もしない。計算したら true。
  function recomputeEntry(entryId) {
    const entry = races.getEntry(entryId);
    if (!entry?.sessionId) return false;
    const session = sessions.get(entry.sessionId);
    if (!session || session.status !== 'finalized') return false;
    const race = races.get(entry.raceId);
    const points = sessions.trackPoints(entry.sessionId);
    if (!race || !points) return false;
    const { finishedMs, turns } = analyzeTrack({
      points, startsAt: race.startsAt, endsAt: raceWindow(race).to, finishLine: race.finishLine,
    });
    races.applyAnalysis(entry.id, race.id, { finishedMs, turns, now: now() });
    return true;
  }

  return {
    recomputeEntry,

    // 記録を finalize したとき。その記録が付いている参加(別のレースにも付いていれば全部)を計算する。失敗しても記録の確定は失敗させない。
    onSessionFinalized(sessionId) {
      try {
        for (const e of races.entriesBySession(sessionId)) recomputeEntry(e.id);
      } catch (e) {
        const { name, frames } = describeError(e);
        log(`[races] recompute after finalize failed: ${name}\n${frames}`);
      }
    },

    // レースの開始時刻・フィニッシュラインが変わったとき。記録のある全参加を計算し直す。
    recomputeRace(raceId) {
      for (const e of races.entriesOf(raceId)) if (e.sessionId) recomputeEntry(e.id);
    },
  };
}

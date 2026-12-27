// server/raceResultService.js
// レースの参加に付いた確定済みの記録から、フィニッシュ時刻と旋回(ペナルティ)を計算して保存する(016)。
// 呼ばれるのは次の 4 つ。
//   - 記録の finalize のあと(routes/sessions.js の onFinalized。その記録が参加に付いていれば)
//   - 参加に記録を付けたとき(PATCH /api/races/:id/entries/me の sessionId。確定済みの記録でも同じ計算をする。同じ記録の再送では呼ばない)
//   - レースの開始時刻・フィニッシュラインを直したとき(全参加を計算し直す)
//   - 1 日のレースを区切ったとき(019。区切りごとのフィニッシュを、艇に付いた全部の記録と、まだ確定していない分の位置の点から計算する)
// 計算そのものは domain/race.js の analyzeTrack(純関数)。保存は racesRepo.applyAnalysis
// (位置の点を消す・手入力のフィニッシュは上書きしない・自動のペナルティは作り直し、取り消し済みは復活させない)。
import { analyzeTrack, cleanPoints, raceWindow } from './domain/race.js';
import { estimateWindAxisSeries, circMedianDeg } from '../src/windaxis.js';
import { describeError } from './domain/errorLog.js';

export function createRaceResultService({ races, sessions, now = () => Date.now(), log = console.error }) {
  // 参加 1 件の航跡(from <= t <= to、since より後)。付いている記録(録り直したら複数)のうち確定したものの点と、その時間の外の位置の点を時刻順につなぐ。
  function entryPoints(entryId, { from, to, since = null }) {
    const out = [];
    const spans = [];
    for (const id of races.sessionIdsOf(entryId)) {
      if (sessions.get(id)?.status !== 'finalized') continue;
      const pts = sessions.trackPoints(id);
      if (!pts?.length) continue;
      spans.push([pts[0].t, pts[pts.length - 1].t]);
      for (const p of pts) if (p.t >= from && p.t <= to && (since === null || p.t > since)) out.push(p);
    }
    for (const p of races.livePoints(entryId, { from, to, since })) if (!spans.some(([a, b]) => p.t >= a && p.t <= b)) out.push(p);
    return cleanPoints(out);
  }

  // 区切ったレースごとのフィニッシュを計算して保存する(手入力は残る)。戻り値は、各レースの時間の中の旋回。
  function recomputeRounds(entry, rounds) {
    if (!rounds.length) return [];
    const points = entryPoints(entry.id, { from: rounds[0].startsAt, to: rounds[rounds.length - 1].goalAt });
    const turns = [];
    for (const r of rounds) {
      const res = analyzeTrack({ points: points.filter((p) => p.t >= r.startsAt && p.t <= r.goalAt), startsAt: r.startsAt, endsAt: r.goalAt, finishLine: r.finishLine });
      races.setAutoRoundFinish(r.id, entry.id, res.finishedMs);
      turns.push(...res.turns);
    }
    return turns;
  }

  // レースごとの風向の推定。計算は Web 版の画面(src/windaxis.js)と同じで、艇ごとの風軸の、全艇の中央値を取る。
  function recomputeWind(raceId) {
    const entries = races.entriesOf(raceId);
    for (const r of races.roundsOf(raceId)) {
      const degs = [];
      for (const e of entries) {
        try {
          const series = estimateWindAxisSeries({ points: entryPoints(e.id, { from: r.startsAt, to: r.goalAt }) });
          if (series.length) degs.push(circMedianDeg(series.map((w) => w.windFromDeg)));
        } catch { /* 推定できない艇は使わない(domain/dayAnalysis.js と同じ) */ }
      }
      races.setRoundWind(r.id, degs.length ? Math.round(circMedianDeg(degs)) % 360 : null);
    }
  }

  // 参加 1 件を計算し直す。参加の結果(区切らないときの着順)は、いまの記録が確定しているときだけ。計算したら true。
  function recomputeEntry(entryId) {
    const entry = races.getEntry(entryId);
    if (!entry) return false;
    const rounds = races.roundsOf(entry.raceId);
    const roundTurns = recomputeRounds(entry, rounds);
    if (!entry.sessionId) return false;
    const session = sessions.get(entry.sessionId);
    if (!session || session.status !== 'finalized') return false;
    const race = races.get(entry.raceId);
    const points = sessions.trackPoints(entry.sessionId);
    if (!race || !points) return false;
    const { finishedMs, turns } = analyzeTrack({
      points, startsAt: race.startsAt, endsAt: raceWindow(race).to, finishLine: race.finishLine,
    });
    const keepLive = races.sessionIdsOf(entry.id).some((id) => sessions.get(id)?.status !== 'finalized');
    // 区切ってあれば、旋回はレースの時間の中だけを数える(レースの間の旋回は罰ではない)。
    races.applyAnalysis(entry.id, race.id, { finishedMs, turns: rounds.length ? roundTurns : turns, now: now(), keepLive });
    return true;
  }

  return {
    recomputeEntry,
    entryPoints,

    // 記録を finalize したとき。その記録が付いている参加(別のレースにも付いていれば全部)を計算する。失敗しても記録の確定は失敗させない。
    onSessionFinalized(sessionId) {
      try {
        const entries = races.entriesBySession(sessionId);
        for (const e of entries) recomputeEntry(e.id);
        for (const raceId of new Set(entries.map((e) => e.raceId))) recomputeWind(raceId);
      } catch (e) {
        const { name, frames } = describeError(e);
        log(`[races] recompute after finalize failed: ${name}\n${frames}`);
      }
    },

    // レースの開始時刻・フィニッシュライン・区切りが変わったとき。全参加を計算し直す。
    recomputeRace(raceId) {
      for (const e of races.entriesOf(raceId)) recomputeEntry(e.id);
      recomputeWind(raceId);
    },
  };
}

// server/domain/dayAnalysis.js — 練習日の風軸・タック/ジャイブ・VMG(アプリの地図用)。純関数。
// 計算は Web 版の画面(src/app.js の recomputeWindAxis・recomputeManeuvers・recomputeVmgWinners)と同じ関数を同じ順で呼ぶ。
// 入力も Web 版と同じ保存済みのもの: 練習のマーク(web_state.marks)、艇ごとの風軸の手動補正(windAxisOverrides)と
// 誤検出の除外(maneuverExclusions)、読込時に除いた時間帯(excludedIntervals)。アプリは計算せず、この結果を表示するだけ。
// 風軸は GPS からの推定値(または手動設定)で、実測値ではない。
import { applyWindAxisOverrides } from '../../src/windaxisoverride.js';
import { detectManeuverEvents, excludeManeuvers } from '../../src/maneuverdetect.js';
import { maneuverSpeedRows, dropImplausibleManeuvers } from '../../src/maneuverspeed.js';
import { assessComparison } from '../../src/analysisconfidence.js';
import { minuteWinnersDetailed } from '../../src/vmgminute.js';
import { summarizeNeonShare } from '../../src/vmg.js';

const round = (v, digits) => { const k = 10 ** digits; return Math.round(v * k) / k; };

// boats: [{ sessionId, track, marks }]。track は sessions.track() の返り値(view 展開済み)。並び順は VMG の同点のときの優先順。
// 返り値:
//   { boats: [{ sessionId, wind: [{ tMs, windFromDeg, manual }], maneuvers: [{ kind, tMs, lat, lon, entryKt, minKt, exitKt, dropKt }] }],
//     vmg: { available, winners: [{ sessionId, lo, hi, pointOfSail, vmg }], shares: [{ sessionId, upwind, downwind }] } }
// 推定・検出に失敗した艇は空(ほかの艇は出す)。share は比較に参加していない走種なら null。
export function analyzeDay(boats) {
  const items = (boats || []).map(({ sessionId, track, marks }) => {
    const points = Array.isArray(track?.points) ? track.points : [];
    const tRange = track?.tRange ?? (points.length ? { start: points[0].t, end: points[points.length - 1].t } : undefined);
    return { sessionId, marks: Array.isArray(marks) ? marks : [], track: { ...track, id: sessionId, points, tRange } };
  });

  const windByTrack = new Map();
  const out = items.map(({ sessionId, track, marks }) => {
    let wind = [];
    try { wind = applyWindAxisOverrides(track, { marks, overrides: track.windAxisOverrides }); } catch { /* 推定失敗は空(Web と同じ) */ }
    windByTrack.set(track, wind);
    let maneuvers = [];
    try {
      const events = excludeManeuvers(detectManeuverEvents(track, wind, { marks }), track.maneuverExclusions);
      maneuvers = dropImplausibleManeuvers(maneuverSpeedRows(track, events));
    } catch { /* 検出失敗はなし(Web と同じ) */ }
    return {
      sessionId,
      wind: wind.map((w) => ({ tMs: w.tMs, windFromDeg: w.windFromDeg, manual: w.source === 'manual' })),
      maneuvers: maneuvers.map((r) => ({
        kind: r.kind, tMs: Math.round(r.tMs), lat: r.lat, lon: r.lon,
        entryKt: round(r.entryKt, 2), minKt: round(r.minKt, 2), exitKt: round(r.exitKt, 2), dropKt: round(r.dropKt, 2),
      })),
    };
  });

  return { boats: out, vmg: compareVmg(items.map((x) => x.track), windByTrack) };
}

function compareVmg(tracks, windByTrack) {
  const none = { available: false, winners: [], shares: [] };
  try {
    const a = assessComparison(tracks, windByTrack, {});
    if (a.level === 'unavailable') return none;
    const d = minuteWinnersDetailed(tracks, windByTrack, { comparable: a.segments, validIntervalsByTrack: a.validIntervalsByTrack });
    return {
      available: true,
      winners: d.winners.map((w) => ({ sessionId: w.track.id, lo: w.lo, hi: w.hi, pointOfSail: w.pointOfSail, vmg: w.vmg })),
      shares: summarizeNeonShare(d.winners, tracks, d.participation).rows.map((r) => ({ sessionId: r.track.id, upwind: r.upwind, downwind: r.downwind })),
    };
  } catch { return none; }
}

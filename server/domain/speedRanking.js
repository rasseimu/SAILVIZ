// server/domain/speedRanking.js — 練習日の最高速ランキング(S6.6)。純関数。
// 速度は連続する点の haversine から求める(端末の speed 欄は使わない)。
// 最高速 = 10 秒の移動平均(各点で終わる窓。時間で重みづけ)の最大値。一瞬のスパイクで勝てないようにする。
import { haversineMeters } from '../../src/gps.js';

const WINDOW_MS = 10_000;
const MS_TO_KN = 3600 / 1852; // m/s → kn
const MIN_SAILING_MPS = 1 / MS_TO_KN; // 1 kn 未満の区間は走っていないとみなす
const round2 = (v) => Math.round(v * 100) / 100;

function segmentsOf(points) {
  const segs = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]; const b = points[i];
    const dt = b.t - a.t;
    if (!(dt > 0)) continue;
    const d = haversineMeters(a, b);
    segs.push({ t0: a.t, t1: b.t, d, v: d / (dt / 1000) });
  }
  return segs;
}

// 窓 [ws, we] の平均速度(m/s)。窓が区間でちゃんと覆われている前提。
function windowAvg(segs, k, ws) {
  const we = segs[k].t1;
  let dist = 0;
  for (let j = k; j >= 0 && segs[j].t1 > ws; j--) {
    const s = segs[j];
    const overlap = Math.min(s.t1, we) - Math.max(s.t0, ws);
    dist += s.v * (overlap / 1000);
  }
  return dist / ((we - ws) / 1000);
}

function rankOne({ sessionId, boatNo, points }) {
  const segs = segmentsOf(points ?? []);
  let topMps = 0; let topAtMs = null; let topEndMs = null;
  if (segs.length) {
    const first = segs[0].t0;
    for (let k = 0; k < segs.length; k++) {
      const we = segs[k].t1;
      const ws = we - WINDOW_MS;
      if (ws < first) continue; // 10 秒ぶん揃わない窓は数えない
      const avg = windowAvg(segs, k, ws);
      if (avg > topMps) { topMps = avg; topAtMs = ws; topEndMs = we; }
    }
    if (topAtMs == null) { // 記録が 10 秒に満たない: 全体の平均
      const total = segs[segs.length - 1].t1 - first;
      topMps = segs.reduce((s, x) => s + x.d, 0) / (total / 1000);
      topAtMs = first; topEndMs = segs[segs.length - 1].t1;
    }
  }
  const kept = segs.filter((s) => s.v >= MIN_SAILING_MPS);
  const keptDist = kept.reduce((s, x) => s + x.d, 0);
  const keptSec = kept.reduce((s, x) => s + (x.t1 - x.t0) / 1000, 0);
  return {
    sessionId, boatNo,
    topSpeedKn: round2(topMps * MS_TO_KN), topAtMs, topEndMs,
    avgSailingKn: keptSec > 0 ? round2((keptDist / keptSec) * MS_TO_KN) : 0,
    distanceM: Math.round(keptDist),
  };
}

export function rankDay(boats) {
  return boats.map(rankOne).sort((a, b) => b.topSpeedKn - a.topSpeedKn);
}

// server/domain/speedRanking.js — 練習日の最高速ランキング(S6.6)。純関数。
// 速度は連続する点の haversine から求める(端末の speed 欄は使わない)。
// 最高速 = 10 秒の移動平均(各点で終わる窓。時間で重みづけ)の最大値。一瞬のスパイクで勝てないようにする。
// Web の艇(rec_sessions.started_ms が null)だけ、Web 版の切り取り範囲(web_state の crop・mode)と
// 軌跡の除外区間(excludedIntervals)を反映する(rankingInput)。アプリで記録した艇には何もかけない。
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

// Web 版の切り取り範囲をこの軌跡の絶対時刻窓 { lo, hi } にする(src/renderer.js の trackWindow と同じ規則)。
// mode === 'elapsed' は軌跡ごとの開始(tRange.start。無ければ先頭の点の t)からの経過、それ以外は絶対 epoch ms。
// crop が無い・オブジェクトでない・数でない・end <= start({0,0} を含む)・基準時刻が無いときは null(全体)。
export function cropWindow({ mode, crop } = {}, track) {
  if (!crop || typeof crop !== 'object') return null;
  const { start, end } = crop;
  if (!Number.isFinite(start) || !Number.isFinite(end) || !(end > start)) return null;
  if (mode !== 'elapsed') return { lo: start, hi: end };
  const base = Number.isFinite(track?.tRange?.start) ? track.tRange.start : track?.points?.[0]?.t;
  if (!Number.isFinite(base)) return null;
  return { lo: base + start, hi: base + end };
}

// ランキングに使う点列を区切りごとに返す([[点...], ...])。
// window: lo <= t <= hi の点だけ残す(境界での補間はしない)。窓の中に点が1つも無ければ窓をかけない(全体)。
// excludedIntervals: [{ lo, hi }](絶対 epoch ms)。除外区間と重なる隣接点の区間(a.t < hi && b.t > lo)で区切る。
//   lo・hi が有限で hi > lo のものだけ使い、それ以外の要素は無視する。
// window も除外区間も無ければ [points](今までどおり1つの区切り)。点が無ければ []。
export function rankingRuns(points, { window = null, excludedIntervals = null } = {}) {
  let pts = Array.isArray(points) ? points : [];
  if (window && Number.isFinite(window.lo) && Number.isFinite(window.hi)) {
    const inWin = pts.filter((p) => p.t >= window.lo && p.t <= window.hi);
    if (inWin.length) pts = inWin;
  }
  if (!pts.length) return [];
  const ex = (Array.isArray(excludedIntervals) ? excludedIntervals : [])
    .filter((e) => e && Number.isFinite(e.lo) && Number.isFinite(e.hi) && e.hi > e.lo);
  if (!ex.length) return [pts];
  const runs = [];
  let cur = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]; const b = pts[i];
    if (ex.some((e) => a.t < e.hi && b.t > e.lo)) { runs.push(cur); cur = []; }
    cur.push(b);
  }
  runs.push(cur);
  return runs;
}

// rankDay に渡す1艇ぶんの { points, window?, excludedIntervals? }。
// session は rec_sessions の行、track は sessions.track() の返り値(view 展開済み)、cropState は { mode, crop }。
// アプリで記録した艇(started_ms あり)は window も excludedIntervals も付けない(今までどおり全体)。
export function rankingInput(session, track, cropState) {
  const points = Array.isArray(track?.points) ? track.points : [];
  if (session?.started_ms != null) return { points };
  return {
    points,
    window: cropState ? cropWindow(cropState, { tRange: track?.tRange, points }) : null,
    excludedIntervals: Array.isArray(track?.excludedIntervals) ? track.excludedIntervals : [],
  };
}

// 10 秒窓は区切りの中に収まるものだけ数える。どの区切りにも窓が無ければ区切りごとの全体平均の最大値。
// 平均・距離は全区切りの 1 kn 以上の区間で集計する。区切りが1つなら今までと同じ結果。
function rankOne({ sessionId, boatNo, points, window, excludedIntervals }) {
  const runs = rankingRuns(points ?? [], { window, excludedIntervals }).map(segmentsOf).filter((segs) => segs.length);
  let topMps = 0; let topAtMs = null; let topEndMs = null;
  for (const segs of runs) {
    const first = segs[0].t0;
    for (let k = 0; k < segs.length; k++) {
      const we = segs[k].t1;
      const ws = we - WINDOW_MS;
      if (ws < first) continue; // 10 秒ぶん揃わない窓は数えない
      const avg = windowAvg(segs, k, ws);
      if (avg > topMps) { topMps = avg; topAtMs = ws; topEndMs = we; }
    }
  }
  if (topAtMs == null) { // 記録が 10 秒に満たない: 区切りごとの全体平均の最大値
    for (const segs of runs) {
      const first = segs[0].t0; const last = segs[segs.length - 1].t1;
      const avg = segs.reduce((s, x) => s + x.d, 0) / ((last - first) / 1000);
      if (topAtMs == null || avg > topMps) { topMps = avg; topAtMs = first; topEndMs = last; }
    }
  }
  const kept = runs.flat().filter((s) => s.v >= MIN_SAILING_MPS);
  const keptDist = kept.reduce((s, x) => s + x.d, 0);
  const keptSec = kept.reduce((s, x) => s + (x.t1 - x.t0) / 1000, 0);
  return {
    sessionId, boatNo,
    topSpeedKn: round2(topMps * MS_TO_KN), topAtMs, topEndMs,
    avgSailingKn: keptSec > 0 ? round2((keptDist / keptSec) * MS_TO_KN) : 0,
    distanceM: Math.round(keptDist),
  };
}

// boats: [{ sessionId, boatNo, points, window?, excludedIntervals? }]。出力のキーと最高速の降順は変えない。
export function rankDay(boats) {
  return boats.map(rankOne).sort((a, b) => b.topSpeedKn - a.topSpeedKn);
}

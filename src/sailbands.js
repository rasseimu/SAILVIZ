// src/sailbands.js
// クローズ(風上)/リーチング(横風)/ランニング(風下)の時間帯を求める純関数群。DOM 非依存(node:test で検証する)。
// 速度の推移グラフと下バーの背景の塗り分けと、コメントに付ける属性(サーバ)が、この同じ判定を使う。走種は GPS からの推定値。
// 風向はその艇のタックだけから推定する(手で直した風軸があればそれを優先)。地図の風軸の系列(windaxis.js の
// estimateWindAxisSeries)は、最後のタックより後をジャイブで埋めるため 30° ほどずれることがあり、リーチと取り違える。
import { bearingDeg, circDiffDeg, circMedianDeg, detectManeuvers, estimateWindFromManeuver,
  preferCloseHauledAnchors, foldAnchorsToHemisphere } from './windaxis.js';
import { normalizeOverrides } from './windaxisoverride.js';
import { excludeManeuvers, turnCenterMs } from './maneuverdetect.js';
import { haversineMeters } from './gps.js';
import { positionAt } from './interpolate.js';

export const BAND_KINDS = Object.freeze(['upwind', 'reach', 'downwind']);

// 帯の背景色(速度の推移グラフと下バー。凡例の色は styles.css の .sp-band-* を同じ値にする)。
// 灰色の濃淡 2 色と橙は、色覚の違いがあっても見分けられる。
export const SAIL_BAND_FILL = Object.freeze({
  upwind: 'rgba(60,64,67,0.08)',
  reach: 'rgba(230,159,0,0.30)',
  downwind: 'rgba(60,64,67,0.22)',
});

export const BAND_DEFAULTS = Object.freeze({
  stepMs: 2000, // この間隔で走種を判定する
  courseHalfMs: 3000, // 進路は前後3秒の両端点を結ぶ方位
  minChordM: 4, // 前後3秒の移動がこれ未満(ほぼ止まっている)なら走種は不定
  minBandMs: 10000, // これより短い帯は捨て、間の短い切れ目はつなぐ(マニューバ・回航でちらつかない)
  upwindBelowDeg: 60, // 風向との角度がこれ未満ならクローズ
  downwindAboveDeg: 130, // これを超えればランニング。間はリーチング
  windTacks: 5, // 時刻に近いこの本数のタックの円周中央値を、その時刻の風向にする
  maxTackTurnDeg: 115, // これより大きい旋回(マーク回航など)は風向の推定に使わない
});

// 1艇の風向の推定に使うタック [{ tMs, windFromDeg }](時刻の昇順)。
function tackWinds(points, { marks, exclusions, maxTackTurnDeg }) {
  // 除外されたマニューバは使わない。除外の区間は画面に出た旋回の時刻で選ぶので、旋回の中心の時刻でも見る
  const excluded = (tMs) => !excludeManeuvers([{ tMs }], exclusions).length;
  const used = detectManeuvers({ points }, { marks }).filter((m) => !exclusions?.length
    || !(excluded(m.tMs) || excluded(turnCenterMs(points, m.tMs) ?? m.tMs)));
  // 誤判別で 180° 反転した推定は、地図の風軸と同じ基準の半球へ折り返す(基準は、タックと、タックの外側のジャイブ)
  const anchors = used.map((m) => ({ ...estimateWindFromManeuver(m), turnDeg: m.turnDeg }));
  return foldAnchorsToHemisphere(preferCloseHauledAnchors(anchors))
    .filter((a) => a.type === 'tack' && a.turnDeg <= maxTackTurnDeg)
    .sort((a, b) => a.tMs - b.tMs);
}

// 時刻 t に近い count 本の風向の円周中央値。list は時刻の昇順。空なら null。
function windNear(list, t, count) {
  if (!list.length) return null;
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].tMs < t) lo = mid + 1;
    else hi = mid;
  }
  const near = [];
  for (let a = lo - 1, b = lo; near.length < count && (a >= 0 || b < list.length);) {
    if (b >= list.length || (a >= 0 && t - list[a].tMs <= list[b].tMs - t)) near.push(list[a--].windFromDeg);
    else near.push(list[b++].windFromDeg);
  }
  return circMedianDeg(near);
}

// 1艇の風向を時刻(絶対 epoch ms)から引く関数 (t) => 度 | null を作る。タックの推定はここで 1 回だけ行う。
// 手で直した風軸(track.windAxisOverrides)の区間は、手動の角度ならその値、再推定ならその区間のタックだけを使う。
// marks は地図の風軸と同じくマーク近傍の旋回を除くのに使う(track.marks があれば、その艇のマークを使う)。
export function bandWindOf(track, { marks = [], ...opts } = {}) {
  const o = { ...BAND_DEFAULTS, ...opts };
  const points = Array.isArray(track?.points) ? track.points : [];
  const tacksOf = (list) => tackWinds(list, {
    marks: track?.marks ?? marks, exclusions: track?.maneuverExclusions, maxTackTurnDeg: o.maxTackTurnDeg,
  });
  const all = tacksOf(points);
  const overrides = normalizeOverrides(track?.windAxisOverrides).map((r) => (r.manualDeg != null ? r
    : { ...r, tacks: tacksOf(points.filter((p) => p.t >= r.start && p.t <= r.end)) }));
  return (t) => {
    const r = overrides.find((x) => t >= x.start && t <= x.end);
    if (r?.manualDeg != null) return r.manualDeg;
    return windNear(r?.tacks.length ? r.tacks : all, t, o.windTacks);
  };
}

// 時刻 absT の1艇の走種('upwind' | 'reach' | 'downwind' | null)。windAt は bandWindOf の返り値。
// ほぼ止まっている・風向が決まらない・航跡の端は null。
export function pointOfSailAt(points, windAt, absT, opts = {}) {
  const o = { ...BAND_DEFAULTS, ...opts };
  const a = positionAt(points, absT - o.courseHalfMs);
  const b = positionAt(points, absT + o.courseHalfMs);
  if (!a || !b || haversineMeters(a, b) < o.minChordM) return null;
  const wind = windAt(absT);
  if (wind == null) return null;
  const angle = Math.abs(circDiffDeg(bearingDeg(a, b), wind));
  if (angle < o.upwindBelowDeg) return 'upwind';
  return angle > o.downwindAboveDeg ? 'downwind' : 'reach';
}

// 軸範囲 range の走種の帯 [{start, end, kind}](軸時刻)。表示中の艇でいちばん多い走種(最多が同数・判定できる艇なしは帯なし)。
// elapsed は各艇自身の開始を0とする(マップと同じ規約)。
export function pointOfSailBands(tracks, { range, mode, marks = [], ...opts } = {}) {
  const o = { ...BAND_DEFAULTS, ...opts };
  if (!(range?.end > range?.start)) return [];
  const boats = (tracks || []).filter((t) => t.visible && Array.isArray(t.points) && t.points.length > 1).map((track) => {
    let windAt = () => null; // 推定に失敗した艇は数えない(ほかの艇の帯は出す)
    try { windAt = bandWindOf(track, { marks, ...o }); } catch { /* 上のとおり */ }
    return { points: track.points, windAt, off: mode === 'elapsed' ? (track.tRange?.start ?? 0) : 0 };
  });
  if (!boats.length) return [];
  // 1) 刻みごとの最多の走種
  const steps = [];
  for (let t = range.start; t <= range.end; t += o.stepMs) {
    const count = { upwind: 0, reach: 0, downwind: 0 };
    for (const b of boats) {
      const k = pointOfSailAt(b.points, b.windAt, t + b.off, o);
      if (k) count[k]++;
    }
    const most = Math.max(...BAND_KINDS.map((k) => count[k]));
    const first = BAND_KINDS.filter((k) => count[k] === most);
    steps.push({ t, kind: most > 0 && first.length === 1 ? first[0] : null });
  }
  // 2) 同じ走種の連続を帯にする
  let bands = [];
  for (const s of steps) {
    const last = bands.at(-1);
    if (s.kind && last && last.kind === s.kind && s.t - last.end <= o.stepMs) last.end = s.t;
    else if (s.kind) bands.push({ start: s.t, end: s.t, kind: s.kind });
  }
  // 3) 短い帯を捨て、同じ走種で切れ目が短いものをつなぐ
  bands = bands.filter((b) => b.end - b.start >= o.minBandMs);
  const out = [];
  for (const b of bands) {
    const last = out.at(-1);
    if (last && last.kind === b.kind && b.start - last.end < o.minBandMs) last.end = b.end;
    else out.push({ ...b });
  }
  // 帯の端を刻みの半分だけ広げ、隣り合う刻みの間を埋める(範囲内に収める)
  return out.map((b) => ({
    kind: b.kind,
    start: Math.max(range.start, b.start - o.stepMs / 2),
    end: Math.min(range.end, b.end + o.stepMs / 2),
  }));
}

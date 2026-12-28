// server/domain/raceLines.js
// スタートラインとゴールラインの自動配置(純関数。DB・HTTP に触れない)。GPS の航跡と推定した風向だけから求める。
// 見本(レース運営の画面)の auto(q) を、緯度経度の本物の点に書き直したもの。結果は推定なので、画面で動かせる。
//   スタートライン  スタートの瞬間に一番風上にいる艇の 2 m 風上に、風向と直角。
//                   次の艇より 12 m を超えて前なら、次の艇に合わせる。中心は横の広がりの真ん中、片側は max(25, 広がり/2 + 10)
//   ゴールライン    1 着ゴール(firstFinishAt)あり: その瞬間、全艇の向きの平均で前から順に、艇の位置へ進行方向と直角の線を置き、
//                   終了までに一番多くの艇が通る艇を選ぶ(同数は前の艇)。線は選んだ艇の進行方向と必ず直角(風向とは無関係)
//                   無し: 終了時の艇の近くで、最後の 3 割の時間に全艇が通った場所に、風向と直角
// 位置は、その時刻の前後の点を線形補間する。前後どちらかの点が 30 秒より離れていたら、その艇は使わない。
// 出せないときは null。

import { FIRST_FINISH_LEAD_MS } from './race.js';

const M_PER_DEG = (6371000 * Math.PI) / 180;
const GAP_MS = 30_000; // 前後の点がこれより離れていたら、間を推定しない
const HEADING_SPAN_MS = 10_000; // 向きは 10 秒前からの移動で見る
const HEADING_MIN_M = 3; // 10 秒でこれより動いていない艇は、向きに使わない(GPS のふらつき)
const START_AHEAD_M = 2;
const START_ALONE_M = 12;
const HALF_MIN_M = 25;
const HALF_START_PAD_M = 10;
const HALF_FINISH_PAD_M = 12;
const PROBE_HALF_M = 60; // 艇を選ぶための仮の線の片側
const NEAR_END_M = 140;
const SAMPLES = 48; // 1 着ゴール無しのとき、最後の 3 割の時間を見る回数
const SAMPLE_SPAN = 0.3;
const WINDOW_POINTS_MAX = 4000; // 線を通ったかを見るとき、1 艇の点はこれくらいまで間引く

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mid = (values) => (Math.min(...values) + Math.max(...values)) / 2;
const spread = (values) => Math.max(...values) - Math.min(...values);

// 点列(t の昇順)の中で、t 以上の最初の添字(無ければ長さ)。
function lowerBound(pts, t) {
  let lo = 0; let hi = pts.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (pts[m].t < t) lo = m + 1; else hi = m;
  }
  return lo;
}

// 時刻 t の位置 {x,y}(点は {t,x,y})。前後の点が 30 秒より離れている・点の外なら null。
function posAt(pts, t) {
  const i = lowerBound(pts, t);
  if (i >= pts.length) return null;
  const b = pts[i];
  if (b.t === t) return { x: b.x, y: b.y };
  if (i === 0) return null;
  const a = pts[i - 1];
  if (t - a.t > GAP_MS || b.t - t > GAP_MS) return null;
  const k = (t - a.t) / (b.t - a.t);
  return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
}

// t0〜t1 の道のり(両端は補間)。間引いて、30 秒より離れた所は区切り(gap: この点の前は空いている)。
function path(pts, t0, t1) {
  const inner = pts.slice(lowerBound(pts, t0), lowerBound(pts, t1 + 1));
  const first = posAt(pts, t0); const last = posAt(pts, t1);
  const all = [...(first ? [{ t: t0, ...first }] : []), ...inner.filter((p) => p.t > t0 && p.t < t1), ...(last ? [{ t: t1, ...last }] : [])];
  const step = Math.ceil((t1 - t0) / WINDOW_POINTS_MAX);
  const out = [];
  let gap = false;
  for (let i = 0; i < all.length; i++) {
    const p = all[i];
    if (i > 0 && p.t - all[i - 1].t > GAP_MS) gap = true;
    const prev = out[out.length - 1];
    const beforeGap = i + 1 < all.length && all[i + 1].t - p.t > GAP_MS;
    if (!prev || gap || beforeGap || i === all.length - 1 || p.t - prev.t >= step) {
      out.push({ t: p.t, x: p.x, y: p.y, gap });
      gap = false;
    }
  }
  return out;
}

// 点 p が線 [a,b] のどちら側にあるか(符号)。
const side = (a, b, p) => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);

// 道のりが線分 line を最初に通る位置(無ければ null)。
function crossing(way, line) {
  const [l0, l1] = line;
  for (let i = 1; i < way.length; i++) {
    const a = way[i - 1]; const b = way[i];
    if (b.gap || (a.x === b.x && a.y === b.y)) continue;
    const sa = side(l0, l1, a); const sb = side(l0, l1, b);
    if (sa * sb > 0 || side(a, b, l0) * side(a, b, l1) > 0) continue;
    const k = sa === sb ? 1 : sa / (sa - sb);
    return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
  }
  return null;
}

// 風向 windDeg(風が吹いてくる向き)の座標。up = 風上へ、cr = 風の横へ。un はその逆変換。
function windAxes(windDeg) {
  const w = (windDeg * Math.PI) / 180;
  const s = Math.sin(w); const c = Math.cos(w);
  return {
    up: (p) => p.x * s + p.y * c,
    cr: (p) => p.x * c - p.y * s,
    un: (v, u) => ({ x: v * c + u * s, y: -v * s + u * c }),
  };
}

function startLine(boats, axes, startsAt) {
  const ps = boats.map((b) => posAt(b, startsAt)).filter(Boolean);
  if (!ps.length || !axes) return null;
  const us = ps.map(axes.up).sort((a, b) => b - a);
  const u = (us.length > 1 && us[0] - us[1] > START_ALONE_M ? us[1] : us[0]) + START_AHEAD_M;
  const vs = ps.map(axes.cr);
  const c0 = mid(vs);
  const half = Math.max(HALF_MIN_M, spread(vs) / 2 + HALF_START_PAD_M);
  return [axes.un(c0 - half, u), axes.un(c0 + half, u)];
}

// 1 着ゴールの瞬間の向きの平均で前から順に、その艇の位置に直角の仮の線を置き、一番多くの艇が通る艇を選ぶ。
function finishFromFirst(boats, firstFinishAt, goalAt) {
  const now = boats.map((b) => posAt(b, firstFinishAt));
  const heading = boats.map((b, i) => {
    const before = posAt(b, firstFinishAt - HEADING_SPAN_MS);
    if (!now[i] || !before) return null;
    const d = dist(now[i], before);
    return d >= HEADING_MIN_M ? { x: (now[i].x - before.x) / d, y: (now[i].y - before.y) / d } : null;
  });
  const movers = heading.map((h, i) => (h ? i : -1)).filter((i) => i >= 0);
  if (!movers.length) return null;
  const mean = movers.reduce((s, i) => ({ x: s.x + heading[i].x, y: s.y + heading[i].y }), { x: 0, y: 0 });
  const ahead = (i) => now[i].x * mean.x + now[i].y * mean.y;
  const ways = boats.map((b) => path(b, firstFinishAt - FIRST_FINISH_LEAD_MS, goalAt));
  let best = null;
  for (const k of [...movers].sort((a, b) => ahead(b) - ahead(a))) {
    const o = now[k]; const d = heading[k];
    const across = (v) => ({ x: o.x + d.y * v, y: o.y - d.x * v }); // 進行方向と直角(右が正)
    const line = [across(-PROBE_HALF_M), across(PROBE_HALF_M)];
    const hits = ways.map((w) => crossing(w, line)).filter(Boolean);
    if (!best || hits.length > best.count) {
      best = { count: hits.length, across, offsets: [0, ...hits.map((x) => (x.x - o.x) * d.y - (x.y - o.y) * d.x)] };
    }
  }
  const c = mid(best.offsets);
  const half = Math.max(HALF_MIN_M, spread(best.offsets) / 2 + HALF_FINISH_PAD_M);
  return [best.across(c - half), best.across(c + half)];
}

// 1 着ゴールを押していないとき: 終了時の艇の近くで、最後の 3 割の時間に全艇が通った場所。
function finishFromEnd(boats, axes, startsAt, goalAt) {
  if (!axes) return null;
  const length = goalAt - startsAt;
  const times = Array.from({ length: SAMPLES + 1 }, (_, k) => goalAt - (length * SAMPLE_SPAN * k) / SAMPLES);
  const tracks = boats.map((b) => times.map((t) => posAt(b, t)).filter(Boolean)).filter((q) => q.length);
  const ends = boats.map((b) => posAt(b, goalAt)).filter(Boolean);
  if (!ends.length || !tracks.length) return null;
  let best = null;
  for (const track of tracks) {
    for (const p of track) {
      if (Math.min(...ends.map((e) => dist(e, p))) > NEAR_END_M) continue;
      const score = tracks.reduce((s, other) => s + Math.min(...other.map((o) => dist(o, p))), 0);
      if (!best || score < best.score) best = { score, p };
    }
  }
  const f = best ? best.p : ends[0];
  const nearest = tracks.map((q) => axes.cr(q.reduce((a, o) => (dist(o, f) < dist(a, f) ? o : a))));
  const c = mid(nearest);
  const half = Math.max(HALF_MIN_M, spread(nearest) / 2 + HALF_FINISH_PAD_M);
  return [axes.un(c - half, axes.up(f)), axes.un(c + half, axes.up(f))];
}

// tracks: 艇ごとの点列 [[{ t, lat, lon }]](t の昇順。同じ時刻の点は無し)。windDeg: 推定した風向(度。無ければ null)。
// 戻り値: { startLine, finishLine }。線は [[lat,lon],[lat,lon]] か null。
export function autoRaceLines({ tracks, windDeg = null, startsAt, firstFinishAt = null, goalAt }) {
  const origin = tracks.find((t) => t.length)?.[0];
  if (!origin) return { startLine: null, finishLine: null };
  const kx = Math.cos((origin.lat * Math.PI) / 180) * M_PER_DEG;
  // 必要な時間の前後(30 秒の余裕を足す)だけを、平面(m)に直す。
  const lo = Math.min(startsAt, firstFinishAt ?? goalAt) - GAP_MS;
  const hi = goalAt + GAP_MS;
  const boats = tracks.map((t) => t.slice(lowerBound(t, lo), lowerBound(t, hi + 1))
    .map((p) => ({ t: p.t, x: (p.lon - origin.lon) * kx, y: (p.lat - origin.lat) * M_PER_DEG })))
    .filter((b) => b.length);
  const axes = windDeg == null ? null : windAxes(windDeg);
  const toLatLon = (line) => (line
    ? line.map((p) => [Number((origin.lat + p.y / M_PER_DEG).toFixed(7)), Number((origin.lon + p.x / kx).toFixed(7))])
    : null);
  return {
    startLine: toLatLon(startLine(boats, axes, startsAt)),
    finishLine: toLatLon(firstFinishAt == null ? finishFromEnd(boats, axes, startsAt, goalAt) : finishFromFirst(boats, firstFinishAt, goalAt)),
  };
}

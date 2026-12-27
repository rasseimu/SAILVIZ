// server/domain/commentMoment.js — コメントが指す時刻の走り(クローズ・リーチング・ランニング)の判定。純関数。
// Web 版の帯(src/sailbands.js の pointOfSailBands)を、その時刻の前後だけに当てる(同じ風向の推定・同じ平滑化・同じ艇の数え方)。
// 走りは GPS と、タックから推定した風向(手で直した風軸があればそれ)からの推定値で、実測値ではない。
import { pointOfSailBands } from '../../src/sailbands.js';

const WINDOW_MS = 60_000; // 時刻の前後に見る幅

// boats: [{ track, marks }](安全艇は呼び出し側が除く)。track は sessions.track() の返り値(points と、
// Web 版で直した windAxisOverrides・maneuverExclusions)。marks はその練習日のマーク。
// 返り値は 'upwind' | 'reach' | 'downwind' | null(帯が無い: 回航・停止・風向を決められない・艇の最多が同数)。
// 航跡の外の時刻の艇は数えない。
export function sailAt({ boats, atMs }) {
  if (!Number.isFinite(atMs)) return null;
  const tracks = [];
  for (const { track, marks = [] } of boats ?? []) {
    const points = track?.points;
    if (!Array.isArray(points) || points.length < 2 || atMs < points[0].t || atMs > points[points.length - 1].t) continue;
    tracks.push({ ...track, visible: true, marks });
  }
  const bands = pointOfSailBands(tracks, { range: { start: atMs - WINDOW_MS, end: atMs + WINDOW_MS }, mode: 'absolute' });
  return bands.find((band) => band.start <= atMs && atMs <= band.end)?.kind ?? null;
}

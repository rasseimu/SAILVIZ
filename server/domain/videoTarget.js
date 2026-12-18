// server/domain/videoTarget.js — 動画がどの艇を撮っているかの判定(純関数。S6.7)。
// 伴走艇(safety)の GPS と各艇の GPS の距離から、動画の時間窓で最も近い艇を撮影対象とみなす。
import { positionAt } from '../../src/interpolate.js';
import { haversineMeters } from '../../src/gps.js';

const MIN_SCORED_SECONDS = 10;

const overlapMs = (s, a, b) => Math.max(0, Math.min(s.endedMs, b) - Math.max(s.startedMs, a));

// 動画の時間窓を撮った伴走艇の記録を選ぶ。撮影者本人の記録が窓を覆うならそれ、次に今の記録(currentSessionId)が窓を覆うならそれ
// (退会で撮影者が外れた動画の判定を変えない)、無ければ重なりが最大のもの(同じなら先頭)。
export function pickSafetySession({ clipStartMs, clipEndMs, uploaderUserId, safetySessions, currentSessionId = null }) {
  const covers = (s) => s.startedMs <= clipStartMs && s.endedMs >= clipEndMs;
  const own = safetySessions.find((s) => s.ownerUserId === uploaderUserId && covers(s));
  if (own) return own.id;
  const current = safetySessions.find((s) => s.id === currentSessionId && covers(s));
  if (current) return current.id;
  let best = null; let bestOverlap = 0;
  for (const s of safetySessions) {
    const o = overlapMs(s, clipStartMs, clipEndMs);
    if (o > bestOverlap) { best = s; bestOverlap = o; }
  }
  return best ? best.id : null;
}

const median = (xs) => {
  const v = [...xs].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

// 窓を 1 秒ごとに見て、安全艇と各艇の両方に位置がある秒だけで距離の中央値を取る(10 秒未満の艇は除く)。
// 最近の艇の中央値が targetMaxM 超、または候補なしなら none。
// 2 番目の中央値が ratio × 最近 かつ 最近 + margin 以上なら high(艇が 1 隻だけでも high)。
// そうでなければ low で、同じ基準を満たさない他の艇を alsoInShot に入れる。
export function detectTarget({ clipStartMs, clipEndMs, safetyPoints, sailing, cfg }) {
  const none = { targetSessionId: null, confidence: 'none', alsoInShot: [] };
  if (!safetyPoints?.length) return none;
  const scored = [];
  for (const b of sailing) {
    const dists = [];
    for (let t = clipStartMs; t <= clipEndMs; t += 1000) {
      const sp = positionAt(safetyPoints, t);
      const bp = sp && positionAt(b.points, t);
      if (sp && bp) dists.push(haversineMeters(sp, bp));
    }
    if (dists.length >= MIN_SCORED_SECONDS) scored.push({ id: b.sessionId, m: median(dists) });
  }
  if (!scored.length) return none;
  scored.sort((x, y) => x.m - y.m);
  const [first, ...rest] = scored;
  if (first.m > cfg.targetMaxM) return none;
  const clear = (o) => o.m >= cfg.targetRatio * first.m && o.m >= first.m + cfg.targetMarginM;
  const close = rest.filter((o) => !clear(o));
  return {
    targetSessionId: first.id,
    confidence: close.length ? 'low' : 'high',
    alsoInShot: close.map((o) => o.id),
  };
}

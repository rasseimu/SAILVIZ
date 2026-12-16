// 動画アイコンを置く位置と、「?」を押したときの選択肢。DOM 非依存。
// 撮った艇の軌跡(sessionId を持つトラック)にだけ置く。基準トラックや最初の可視トラックには置かない。
import { positionAt } from './interpolate.js';

// video: mergeVideos の1件({ t, offsetMs, target, filmedFromSessionId })。tracksBySessionId: { [sessionId]: { points } }。
// none は撮った艇(filmedFromSessionId)の軌跡に「?」で置く。撮った艇が分からなければタイムラインのみ(別の艇には置かない)。
// 返り値 { sessionId, lat, lon, badge: null|'?' }。置けない(軌跡が無い・時刻が範囲外)なら null(タイムラインのみ)。
export function placeVideoIcon(video, tracksBySessionId) {
  const target = video?.target ?? {};
  const confidence = target.confidence ?? 'none';
  let sessionId; let badge;
  if (confidence !== 'none' && target.sessionId) {
    sessionId = target.sessionId;
    badge = confidence === 'high' ? null : '?';
  } else if (video?.filmedFromSessionId) {
    sessionId = video.filmedFromSessionId;
    badge = '?';
  } else {
    return null;
  }
  const tr = tracksBySessionId?.[sessionId];
  if (!tr?.points) return null;
  const pos = positionAt(tr.points, video.t + (video.offsetMs ?? 0));
  return pos ? { sessionId, lat: pos.lat, lon: pos.lon, badge } : null;
}

// タイムラインの動画の帯 { id, t, tEnd }。ずれ(offsetMs)を両端に足す。長さ不明なら tEnd は null(点)。
export function videoSpan(v) {
  const t = v.t + (v.offsetMs ?? 0);
  return { id: v.id, t, tEnd: v.durationMs != null ? t + v.durationMs : null };
}

// 「撮った艇は?」の選択肢の表示名。crew は API の形 [{ userId, name }]。
export function candidateLabel(se) {
  const names = (Array.isArray(se?.crew) ? se.crew : []).map((c) => (typeof c === 'string' ? c : c?.name)).filter(Boolean);
  return `${se.boatNo || se.id}${names.length ? `(${names.join('・')})` : ''}`;
}

// 「?」アイコンの選択肢。low = 同じ場面に映る艇 + 推定した艇、none = 出走した全艇。sessions は GET .../sessions の配列。
export function chooserCandidates(video, sessions) {
  const sailing = (Array.isArray(sessions) ? sessions : []).filter((s) => s.role === 'sailing');
  const t = video?.target ?? {};
  if (t.confidence === 'low') {
    const ids = new Set([...(t.alsoInShot ?? []), ...(t.sessionId ? [t.sessionId] : [])]);
    return sailing.filter((s) => ids.has(s.id));
  }
  return sailing;
}

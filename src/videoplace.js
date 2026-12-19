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

// 練習日の艇の軌跡を、地図に重ね描きする分(drawn)と動画アイコンを置く分(bySession)に振り分ける。
// sessions: GET .../sessions の配列。tracks: sessions と同じ順の GET /api/sessions/:id/track の応答(取れなければ null)。
// 重ね描きはアプリで記録した艇(開始時刻 startedMs あり)だけ。開始時刻の無い艇は Web で取り込んだ艇で、
// 練習の軌跡(state.tracks)として切り取り範囲つきで既に描かれているので重ねない。
// アイコンは全艇の軌跡に置く(Web の艇を撮影対象にした動画も、その艇の軌跡上に出す)。
// 色はアプリの艇の中での順番で palette から振る(軌跡が取れなかった艇も順番には数える)。Web の艇は描かないので color: null。
// 返り値 { drawn: [項目], bySession: { [sessionId]: 項目 } }。点の無い軌跡はどちらにも入れない。
export function dayTrackEntries(sessions, tracks, palette = []) {
  const drawn = []; const bySession = {};
  let appIndex = 0;
  (Array.isArray(sessions) ? sessions : []).forEach((se, k) => {
    if (se == null) return;
    const app = se.startedMs != null;
    const colorIndex = app ? appIndex++ : -1;
    const tr = Array.isArray(tracks) ? tracks[k] : null;
    if (!Array.isArray(tr?.points) || !tr.points.length) return;
    const safety = se.role === 'safety';
    const entry = {
      id: `session:${se.id}`, name: safety ? '安全艇' : (se.boatNo || se.id), sessionId: se.id, role: se.role,
      color: app && palette.length ? palette[colorIndex % palette.length] : null, visible: true, points: tr.points,
      tRange: tr.tRange ?? { start: tr.points[0].t, end: tr.points[tr.points.length - 1].t },
    };
    bySession[se.id] = entry;
    if (app) drawn.push(entry);
  });
  return { drawn, bySession };
}

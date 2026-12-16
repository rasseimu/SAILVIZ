// server/videoTargetService.js — 動画の撮影対象の判定を DB につなぐ(S6.7)。
// retargetVideo(id): 1 本を判定し直す。retargetDay(orgId, date): その日の動画すべて。
// 手動で決めた動画(target_source='manual')は触らない。
import { detectTarget, pickSafetySession } from './domain/videoTarget.js';

export function createVideoTargetService({ videos, sessions, cfg }) {
  // 軌跡の読み出しは呼び出しごとに 1 回だけ(retargetDay の動画の数だけ読み直さない)。
  const trackCache = () => {
    const memo = new Map();
    return (id) => {
      if (!memo.has(id)) memo.set(id, sessions.track(id)?.points ?? []);
      return memo.get(id);
    };
  };

  // 判定に使う伴走艇・各艇の記録(その日の finalized 練習)。
  const daySessions = (orgId, date) => {
    const rows = sessions.listByOrgDate(orgId, date);
    return {
      safety: rows.filter((s) => s.role === 'safety')
        .map((s) => ({ id: s.id, ownerUserId: s.owner_user_id, startedMs: s.started_ms, endedMs: s.ended_ms })),
      sailing: rows.filter((s) => s.role !== 'safety').map((s) => s.id),
    };
  };

  const apply = (v, { safety, sailing }, pointsOf) => {
    // 動画の時間窓: offsetMs は動画時刻を GPS 時刻へ合わせるずれ。
    const clipStartMs = v.recordedAt + v.offsetMs;
    const clipEndMs = clipStartMs + v.durationS * 1000;
    // 既に決めた撮った艇(filmed_from)がまだその日の伴走艇ならそれを使う(退会で投稿者が外れた動画でも変えない)。無ければ従来の判定。
    const safetyId = safety.some((s) => s.id === v.filmedFromSessionId) ? v.filmedFromSessionId
      : pickSafetySession({ clipStartMs, clipEndMs, uploaderUserId: v.uploaderUserId, safetySessions: safety });
    const r = safetyId
      ? detectTarget({
        clipStartMs, clipEndMs, safetyPoints: pointsOf(safetyId),
        sailing: sailing.map((id) => ({ sessionId: id, points: pointsOf(id) })), cfg,
      })
      : { targetSessionId: null, confidence: 'none', alsoInShot: [] };
    return videos.setTarget(v.id, {
      targetSessionId: r.targetSessionId, confidence: r.confidence, alsoInShot: r.alsoInShot,
      source: 'auto', filmedFromSessionId: safetyId,
    });
  };

  return {
    retargetVideo(id) {
      const v = videos.get(id);
      if (!v || v.targetSource === 'manual') return v;
      return apply(v, daySessions(v.orgId, v.practiceDate), trackCache());
    },

    retargetDay(orgId, date) {
      const ctx = daySessions(orgId, date);
      const pointsOf = trackCache();
      for (const v of videos.listByDay(orgId, date)) {
        if (v.targetSource === 'manual' || v.status === 'uploading' || v.status === 'failed') continue;
        apply(v, ctx, pointsOf);
      }
    },
  };
}

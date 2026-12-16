// server/videoTargetService.js — 動画の撮影対象の判定を DB につなぐ(S6.7)。
// retargetVideo(id): 1 本を判定し直す。retargetDay(orgId, date): その日の動画すべて。
// 手動で決めた動画(target_source='manual')は触らない。
import { detectTarget, pickSafetySession } from './domain/videoTarget.js';

export function createVideoTargetService({ videos, sessions, cfg }) {
  const pointsOf = (id) => sessions.track(id)?.points ?? [];

  // 判定に使う伴走艇・各艇の記録(その日の finalized 練習)。
  const daySessions = (orgId, date) => {
    const rows = sessions.listByOrgDate(orgId, date);
    return {
      safety: rows.filter((s) => s.role === 'safety')
        .map((s) => ({ id: s.id, ownerUserId: s.owner_user_id, startedMs: s.started_ms, endedMs: s.ended_ms })),
      sailing: rows.filter((s) => s.role !== 'safety').map((s) => s.id),
    };
  };

  const apply = (v, { safety, sailing }) => {
    // 動画の時間窓: offsetMs は動画時刻を GPS 時刻へ合わせるずれ。
    const clipStartMs = v.recordedAt + v.offsetMs;
    const clipEndMs = clipStartMs + v.durationS * 1000;
    const safetyId = pickSafetySession({ clipStartMs, clipEndMs, uploaderUserId: v.uploaderUserId, safetySessions: safety });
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
      return apply(v, daySessions(v.orgId, v.practiceDate));
    },

    retargetDay(orgId, date) {
      const ctx = daySessions(orgId, date);
      for (const v of videos.listByDay(orgId, date)) {
        if (v.targetSource === 'manual' || v.status === 'uploading' || v.status === 'failed') continue;
        apply(v, ctx);
      }
    },
  };
}

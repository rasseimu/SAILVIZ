// server/commentMomentService.js — コメントを作るときに 1 回だけ、指す時刻・走り(クローズ・リーチング・ランニング)・レースを決める窓口。
// ここで決めた値を comments に保存し、以降は計算し直さない(反省の一覧は保存値だけを返す)。
// 対象を読めるかの判定は呼ぶ側が済ませておく。判定のもとにする記録は次のとおり。
//   走り   記録のコメントはその記録。動画は撮影対象の艇(本人だけの公開の記録でも使う。出るのは走りの種類だけ)。
//          練習日と、撮影対象の無い動画は、書いた人が読める艇でいちばん多い走り。撮影対象があって時刻の航跡が無いときは、ほかの艇を見ず属性なし。
//   レース 記録のコメントはその記録、動画は撮影対象の艇。練習日と、撮影対象の無い動画は、その日の確定した記録すべて
//          (レースの記録は本人だけの公開なので、読める記録に絞らない)。書いた人が読めるレースがちょうど 1 つのときだけ。
// 共有リンクでは、どちらも sessionRows(共有で見える記録)だけから決める。撮影対象の艇がその外なら、走りもレースも付けない。
// resolve は例外を投げない(判定に失敗しても、コメントは保存できる)。
import { sailAt } from './domain/commentMoment.js';
import { createRaceReadable } from './raceAccess.js';
import { describeError } from './domain/errorLog.js';

const isSailing = (row) => (row.role ?? 'sailing') !== 'safety';

export function createCommentMomentService({ sessions, videos = null, races = null, access, log = (m) => console.error(m) }) {
  const canRead = createRaceReadable(races);
  const guard = (what, fn) => {
    try { return fn(); } catch (e) {
      log(`[comment-moment] ${what} failed: ${describeError(e).name}`); // 例外の本文は出さない(入力の断片が入りうる)
      return null;
    }
  };

  // その練習日の確定した記録の全部(読めるかは見ない)。レースを探すときだけ使う。
  const recordedOn = (dayIds) => dayIds.flatMap((id) => access.partsOfDay(id)?.sessions.map((p) => p.row) ?? [])
    .filter((s) => s.status === 'finalized');

  // → { sailing: 走りを見る記録の行, racing: レースを探す記録の行 }
  function scope(subject, { targetType, targetId, sessionRows }) {
    if (targetType === 'day') {
      if (sessionRows) return { sailing: sessionRows, racing: sessionRows };
      return { sailing: access.day(subject, targetId)?.sessions ?? [], racing: recordedOn([targetId]) };
    }
    if (targetType === 'session') {
      const own = sessionRows ? sessionRows.find((s) => s.id === targetId) : access.session(subject, targetId)?.session;
      const rows = own ? [own] : [];
      return { sailing: rows, racing: rows };
    }
    const video = videos.get(targetId);
    const filmed = video.targetSessionId ? sessions.get(video.targetSessionId) : null;
    if (filmed) {
      const rows = sessionRows && !sessionRows.some((s) => s.id === filmed.id) ? [] : [filmed];
      return { sailing: rows, racing: rows };
    }
    return {
      sailing: sessionRows ?? access.daysOfVideo(subject, video).flatMap((d) => d.sessions),
      racing: sessionRows ?? recordedOn(access.dayIdsOfVideo(video)),
    };
  }

  function sailOf({ sailing }, atMs) {
    const marks = new Map(); // 練習日 id -> その日のマーク
    const marksOf = (dayId) => {
      if (!marks.has(dayId)) marks.set(dayId, sessions.marksOf(dayId)?.marks ?? []);
      return marks.get(dayId);
    };
    const boats = [];
    for (const row of sailing) {
      if (row.status !== 'finalized' || !isSailing(row)) continue;
      const track = sessions.track(row.id);
      const points = track?.points;
      // この時刻の航跡が無い艇は、風向を推定するまでもないので渡さない
      if (points?.length && points[0].t <= atMs && atMs <= points[points.length - 1].t) boats.push({ track, marks: marksOf(row.practice_day_id) });
    }
    return sailAt({ boats, atMs });
  }

  // その時刻に開催中で、書いた人が読めるレースが、ちょうど 1 つのときだけ。
  function raceOf(subject, { racing }, atMs) {
    const ids = (races?.raceIdsAt(racing.map((s) => s.id), atMs) ?? []).filter((id) => canRead(subject, races.get(id)));
    return ids.length === 1 ? ids[0] : null;
  }

  // 動画の時刻は 撮影開始 + ずれ補正 + 再生位置。ほかはアプリが送った atMs(無ければ判定しない)。
  function timeOf({ targetType, targetId, positionMs, atMs }) {
    if (['note', 'goal', 'comment'].includes(targetType)) return null;
    if (targetType !== 'video') return atMs ?? null;
    const v = videos.get(targetId);
    const t = v ? Math.round(v.recordedAt + v.offsetMs + positionMs) : NaN;
    return Number.isSafeInteger(t) ? t : null;
  }

  return {
    // → { atMs, sail: 'upwind' | 'reach' | 'downwind' | null, raceId }
    resolve(subject, input) {
      const atMs = guard('time', () => timeOf(input));
      if (atMs == null) return { atMs: null, sail: null, raceId: null };
      const found = guard('scope', () => scope(subject, input));
      return {
        atMs,
        sail: found ? guard('sail', () => sailOf(found, atMs)) : null,
        raceId: found ? guard('race', () => raceOf(subject, found, atMs)) : null,
      };
    },
  };
}

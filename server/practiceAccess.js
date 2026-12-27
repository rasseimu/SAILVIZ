// server/practiceAccess.js
// 練習日・記録・動画を「この主体は読めるか」を、DB から中身を集めて domain/comments.js の readableInDay に渡して答える。
// 練習日 API(routes/practiceDays.js)・コメント(routes/comments.js)・通報(routes/reports.js)が共有する窓口で、
// 読めるかの規則そのものは domain/comments.js の 1 か所(共有リンクで読める人もそこへ足す)。ここは集めるだけ。
// 練習日の動画は、練習日の組織 × 日付(videos.org_id・practice_date)のもの。個人の練習日には動画は属さない。
// videos が無いサーバ(テスト)では、動画は常に空。
// partsOfDay(絞り込み前の中身)は、共有リンクで読める人の規則(readableViaShare。routes/shares.js)が使う。
import { sessionTarget } from './routes/sessions.js';
import { readableInDay, canReadVideo, canReadNote } from './domain/comments.js';

export function createPracticeAccess({ app, sessions, videos = null }) {
  const sessionPart = (row) => ({ row, target: sessionTarget(sessions, row) });

  // 練習日 1 つの全部(読めるかは見ない)。無ければ null。
  const partsOfDay = (dayId) => {
    const p = app.dayParts(dayId);
    if (!p) return null;
    return {
      day: p.day,
      sessions: p.sessions.map(sessionPart),
      reflections: p.reflections.map((row) => ({ row, target: app.reflectionTarget(row) })),
      videos: p.day.org_id != null && videos ? videos.listByDay(p.day.org_id, p.day.date) : [],
    };
  };

  // 練習日が主体に読めれば { day, sessions, reflections, videos, dayComments }(読める中身だけ。dayComments は練習日のコメントを読み書きできるか)、読めない・無ければ null。
  const day = (subject, dayId) => {
    const parts = partsOfDay(dayId);
    return parts ? readableInDay(subject, parts) : null;
  };

  // 動画の日(組織 × 日付)の練習日の ID(読めるかは見ない。作った順)と、そのうち主体に読めるもの(day と同じ形)。無ければ空。
  const dayIdsOfVideo = (v) => (v ? app.dayIdsOn(v.orgId, v.practiceDate) : []);
  const daysOfVideo = (subject, v) => dayIdsOfVideo(v).map((id) => day(subject, id)).filter(Boolean);

  // 記録が主体に読めれば { session: 行, day: 練習日の行 | null }、読めない・無ければ null。練習日に属す記録は、その練習日の中で判定する。
  const session = (subject, sessionId) => {
    const row = sessions.get(sessionId);
    if (!row) return null;
    const parts = (row.practice_day_id && partsOfDay(row.practice_day_id)) || { day: null, sessions: [sessionPart(row)] };
    const seen = readableInDay(subject, parts);
    return seen?.sessions.some((s) => s.id === row.id) ? { session: row, day: seen.day } : null;
  };

  // 動画が主体に読めれば行、読めない・無ければ null。
  const video = (subject, videoId) => {
    const v = videos?.get(videoId) ?? null;
    return canReadVideo(subject, v) ? v : null;
  };

  // コメントの対象(day・session・video・note)が主体に読めれば { orgId }(day は練習日のコメントを読める人だけ。session・video はその記録・動画が読める人。
  // note は本人だけ)(コメントに付ける組織。個人の練習日と note は null)、読めなければ null。
  const target = (subject, type, id) => {
    if (type === 'note') return canReadNote(subject, id) ? { orgId: null } : null;
    if (type === 'day') {
      const v = day(subject, id);
      return v?.dayComments ? { orgId: v.day.org_id ?? null } : null; // 練習日のコメントは組織の部員(個人の練習日は持ち主)だけ
    }
    if (type === 'session') {
      const r = session(subject, id);
      return r ? { orgId: r.session.org_id ?? r.day?.org_id ?? null } : null;
    }
    if (type === 'video') {
      const v = video(subject, id);
      return v ? { orgId: v.orgId } : null;
    }
    return null;
  };

  return { day, dayIdsOfVideo, daysOfVideo, session, video, target, partsOfDay };
}

// server/commentDay.js
// コメントがどの練習日のものか(反省の一覧 routes/reflectionFeed.js と練習進捗 routes/progressBoard.js で共用)。
import { jstDate } from './repos/practiceDayFor.js';

// キーごとに 1 回だけ fn を呼ぶ(リクエストの中の使い捨て)。
export const memo = (fn) => {
  const cache = new Map();
  return (key, ...args) => {
    if (!cache.has(key)) cache.set(key, fn(key, ...args));
    return cache.get(key);
  };
};

// → { dayFor(c): 練習日の行 | null, practiceDateOf(c): 'YYYY-MM-DD' }。
//   practiceDate = note は選んだ日、ほかは練習日の日付。どちらも無ければ、海上の時刻か書いた時刻の JST の日付。
export function createDayFor(subject, access) {
  const dayOf = memo((id) => access.day(subject, id)?.day ?? null);
  const dayOfTarget = memo((key, c) => {
    if (c.targetType === 'day') return dayOf(c.targetId);
    if (c.targetType === 'session') return access.session(subject, c.targetId)?.day ?? null;
    if (c.targetType === 'video') {
      const v = access.video(subject, c.targetId);
      const days = access.daysOfVideo(subject, v);
      // 同じ日に練習日が複数あれば、撮影対象の記録がある日。
      return (days.find((d) => d.sessions.some((s) => s.id === v.targetSessionId)) ?? days[0])?.day ?? null;
    }
    return null; // note
  });
  const dayFor = (c) => dayOfTarget(`${c.targetType}:${c.targetId}`, c);
  return { dayFor, practiceDateOf: (c) => c.practiceDate ?? dayFor(c)?.date ?? jstDate(c.atMs ?? c.createdAt) };
}

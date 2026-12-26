// server/dayAnalysisService.js — 読める記録の行から練習日の解析(domain/dayAnalysis.js)を作る窓口。
// 組織の練習日・個人の練習日・共有された練習の 3 つのルートが共用する。読めるかの判定は呼ぶ側が済ませておく。
// 計算は 1 日で数百 ms かかりうるので、直近の結果を覚えておく。軌跡・マーク・手動補正の書き込みは必ず練習日の rev を上げるので、
// 記録 id と練習日の rev が同じなら結果も同じ。
import { analyzeDay } from './domain/dayAnalysis.js';

const CACHE_MAX = 20;

export function createDayAnalysisService({ sessions }) {
  const cache = new Map(); // key -> 結果(古い順)
  // rows: rec_sessions の行(読めるものだけ)。安全艇は比較の対象でないので除く。
  return function analyze(rows) {
    const boats = rows.filter((s) => (s.role ?? 'sailing') !== 'safety');
    const days = new Map(); // 練習日 id -> { rev, marks }
    for (const s of boats) if (!days.has(s.practice_day_id)) days.set(s.practice_day_id, sessions.marksOf(s.practice_day_id));
    const key = JSON.stringify(boats.map((s) => [s.id, s.practice_day_id, days.get(s.practice_day_id)?.rev ?? null]));
    let result = cache.get(key);
    if (result) cache.delete(key);
    else {
      result = analyzeDay(boats.map((s) => ({
        sessionId: s.id, track: sessions.track(s.id), marks: days.get(s.practice_day_id)?.marks,
      })));
    }
    cache.set(key, result);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return result;
  };
}

// server/domain/calendar.js
// ホームのカレンダー(calendar_days)と、練習日ごとの目標(practice_goals)の入力検証(純関数)。022。
// 戻り値は { ok:true, value } または { ok:false, message }(domain/goals.js と同じ形)。
// 字数は見た目の文字で数える(絵文字も 1 字。アプリの表示と同じ)。
import { isYmd, EVENT_NAME_MAX, EVENT_VENUE_MAX } from './goals.js';

export const CALENDAR_KINDS = ['practice', 'race'];
export const CALENDAR_NOTE_MAX = 50;
export const CALENDAR_DATES_MAX = 62; // 1 回にまとめて入れられる日数
export const CALENDAR_DAYS_MAX = 2000; // 1 つのカレンダー(組織か個人)の件数
export const PRACTICE_GOAL_MAX = 100;

const bad = (message) => ({ ok: false, message });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const chars = (s) => {
  let n = 0;
  for (const _ of new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(s)) n += 1; // eslint-disable-line no-unused-vars
  return n;
};

// 任意の 1 行の文字列。null・空は null。改行は空白にする。長すぎ・型違いは undefined。
const optionalLine = (v, max) => {
  if (v === null) return null;
  if (typeof v !== 'string' || v.length > max * 20) return undefined; // 1 字が長い組み文字でも、際限なく数えない
  const t = v.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ').trim();
  if (chars(t) > max) return undefined;
  return t === '' ? null : t;
};

function detailsOf(body, value) {
  for (const [key, max] of [['name', EVENT_NAME_MAX], ['venue', EVENT_VENUE_MAX], ['note', CALENDAR_NOTE_MAX]]) {
    if (body[key] === undefined) continue;
    const v = optionalLine(body[key], max);
    if (v === undefined) return bad(`${key} は ${max} 字までにしてください`);
    value[key] = v;
  }
  return null;
}

// 追加。dates(1〜62 日)のそれぞれに同じ内容で入れる。大会は name が必須。練習の name・venue は捨てる。
export function validateCalendarCreate(body) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  if (!CALENDAR_KINDS.includes(body.kind)) return bad(`kind は ${CALENDAR_KINDS.join('・')} のどれかにしてください`);
  const { dates } = body;
  if (!Array.isArray(dates) || dates.length < 1 || dates.length > CALENDAR_DATES_MAX || !dates.every(isYmd)) {
    return bad(`dates は YYYY-MM-DD の日付の配列(1〜${CALENDAR_DATES_MAX} 件)にしてください`);
  }
  const value = { kind: body.kind, dates: [...new Set(dates)].sort(), name: null, venue: null, note: null };
  const e = detailsOf(body, value);
  if (e) return e;
  if (value.kind === 'practice') { value.name = null; value.venue = null; } else if (!value.name) return bad('大会は name が必要です');
  return { ok: true, value };
}

// 1 件の変更。送ったキーだけ検証する。空の更新は不可。大会に名前があるかは、今の行と合わせて calendarNext が見る。
export function validateCalendarPatch(body) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  const value = {};
  if (body.kind !== undefined) {
    if (!CALENDAR_KINDS.includes(body.kind)) return bad(`kind は ${CALENDAR_KINDS.join('・')} のどれかにしてください`);
    value.kind = body.kind;
  }
  if (body.date !== undefined) {
    if (!isYmd(body.date)) return bad('date は YYYY-MM-DD の日付にしてください');
    value.date = body.date;
  }
  const e = detailsOf(body, value);
  if (e) return e;
  if (!Object.keys(value).length) return bad('更新する項目がありません');
  return { ok: true, value };
}

// 今の 1 件に変更を重ねた形。大会なのに名前が無ければ不可。
export function calendarNext(cur, patch) {
  const next = { ...cur, ...patch };
  if (next.kind === 'practice') { next.name = null; next.venue = null; } else if (!next.name) return bad('大会は name が必要です');
  return { ok: true, value: next };
}

// 目標。空は「消す」。改行は残す。orgId はこの組織の部員に見せる印(023。無ければ本人だけ)。
export function validatePracticeGoal(body) {
  if (!isObj(body) || typeof body.text !== 'string' || body.text.length > PRACTICE_GOAL_MAX * 20 || chars(body.text.trim()) > PRACTICE_GOAL_MAX) {
    return bad(`text は ${PRACTICE_GOAL_MAX} 字までの文字列にしてください`);
  }
  const { orgId = null } = body;
  if (orgId !== null && (typeof orgId !== 'string' || !orgId || orgId.length > 200)) return bad('orgId は組織の ID にしてください');
  return { ok: true, value: { text: body.text.trim(), orgId } };
}

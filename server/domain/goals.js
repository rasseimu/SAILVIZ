// server/domain/goals.js
// 目標・大会の入力検証(純関数。DB・HTTP・時刻に触れない)。016。
// 戻り値は { ok:true, value } または { ok:false, message }(domain/accountInput.js と同じ形)。
//  - 個人の目標の期間: PUT /api/me/roadmap の goalStartDate・goalWeeks
//  - 組織の目標: PUT /api/orgs/:orgId/goal の goal・startDate・weeks
//  - 大会: POST・PATCH /api/me/events
// 日付は 'YYYY-MM-DD'(実在する日だけ)。期間(週)は 1〜52 の整数。

export const GOAL_MAX = 200; // 組織の目標の文字数
export const EVENT_NAME_MAX = 100;
export const EVENT_VENUE_MAX = 100;
export const EVENTS_PER_USER = 200;
export const WEEKS_MAX = 52;

const bad = (message) => ({ ok: false, message });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// 'YYYY-MM-DD' で、暦に実在する日(2027-02-29 などは不可)。
export function isYmd(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number);
  if (y < 1000 || m < 1 || m > 12 || d < 1) return false; // Date.UTC は 0〜99 年を 1900 年代に読み替えるので 4 桁の年だけ受ける
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate(); // m 月の末日(Date.UTC の月は 0 始まりなので、m は「翌月の 0 日」になる)
}
export const isWeeks = (v) => Number.isInteger(v) && v >= 1 && v <= WEEKS_MAX;

// 期間の 2 つ(開始日・週数)。undefined = 送らなかった(今の値を残す)。null = 消す。
// startKey・weeksKey は本文のキー名(個人: goalStartDate/goalWeeks、組織: startDate/weeks)。
// 戻り値の value は { startDate?, weeks? }(送ったキーだけ)。
export function validatePlan(b, { startKey, weeksKey }) {
  const value = {};
  if (b[startKey] !== undefined) {
    if (b[startKey] !== null && !isYmd(b[startKey])) return bad(`${startKey} は YYYY-MM-DD の日付か null にしてください`);
    value.startDate = b[startKey];
  }
  if (b[weeksKey] !== undefined) {
    if (b[weeksKey] !== null && !isWeeks(b[weeksKey])) return bad(`${weeksKey} は 1〜${WEEKS_MAX} の整数か null にしてください`);
    value.weeks = b[weeksKey];
  }
  return { ok: true, value };
}

// PUT /api/orgs/:orgId/goal。goal は必須(0〜200 字。空は目標を消す)、期間は任意。
export function validateOrgGoal(body) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  if (typeof body.goal !== 'string' || body.goal.length > GOAL_MAX) return bad(`goal は ${GOAL_MAX} 字までの文字列にしてください`);
  const plan = validatePlan(body, { startKey: 'startDate', weeksKey: 'weeks' });
  if (!plan.ok) return plan;
  return { ok: true, value: { goal: body.goal, ...plan.value } };
}

const venueOf = (v) => {
  if (v === null) return { ok: true, value: null };
  if (typeof v !== 'string') return bad('venue は文字列か null にしてください');
  const t = v.trim();
  if (t.length > EVENT_VENUE_MAX) return bad(`venue は ${EVENT_VENUE_MAX} 字までにしてください`);
  return { ok: true, value: t === '' ? null : t };
};
const nameOf = (v) => {
  const t = typeof v === 'string' ? v.trim() : '';
  if (!t || t.length > EVENT_NAME_MAX) return bad(`name は 1〜${EVENT_NAME_MAX} 字にしてください`);
  return { ok: true, value: t };
};

// POST /api/me/events。name・eventDate は必須、venue・pinned は任意(既定は null・false)。
export function validateEventCreate(body) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  const name = nameOf(body.name);
  if (!name.ok) return name;
  if (!isYmd(body.eventDate)) return bad('eventDate は YYYY-MM-DD の日付にしてください');
  let venue = { ok: true, value: null };
  if (body.venue !== undefined) { venue = venueOf(body.venue); if (!venue.ok) return venue; }
  if (body.pinned !== undefined && typeof body.pinned !== 'boolean') return bad('pinned は true か false にしてください');
  return { ok: true, value: { name: name.value, eventDate: body.eventDate, venue: venue.value, pinned: body.pinned === true } };
}

// PATCH /api/me/events/:id。送ったキーだけ検証する。空の更新は不可。
export function validateEventPatch(body) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  const value = {};
  if (body.name !== undefined) { const r = nameOf(body.name); if (!r.ok) return r; value.name = r.value; }
  if (body.eventDate !== undefined) {
    if (!isYmd(body.eventDate)) return bad('eventDate は YYYY-MM-DD の日付にしてください');
    value.eventDate = body.eventDate;
  }
  if (body.venue !== undefined) { const r = venueOf(body.venue); if (!r.ok) return r; value.venue = r.value; }
  if (body.pinned !== undefined) {
    if (typeof body.pinned !== 'boolean') return bad('pinned は true か false にしてください');
    value.pinned = body.pinned;
  }
  if (!Object.keys(value).length) return bad('更新する項目がありません');
  return { ok: true, value };
}

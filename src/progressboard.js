// 練習進捗の画面に並べるデータ(純関数)。部員 × 練習日ごとに、目標・反省・コメントをまとめる。
//   board = GET /api/orgs/:id/progress-board(アプリとこの画面で書いた分。無ければ null)
//   old   = progressstore.js の summarize(練習に入っている以前の目標・課題・発見)
export const KINDS = [
  { key: '', label: 'すべて' },
  { key: 'rig', label: '艤装' }, { key: 'start', label: 'スタート' }, { key: 'upwind', label: 'クローズ' },
  { key: 'reach', label: 'リーチング' }, { key: 'downwind', label: 'ランニング' }, { key: 'tactics', label: 'タクティクス' },
];
export const kindLabel = (key) => KINDS.find((k) => k.key === key)?.label ?? key;

const ymd = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' });
export const jstYmd = (ms) => ymd.format(new Date(ms));

// '2026-12-27' → '12/27（日）'。今年でなければ年を付ける。
export function dayLabel(date, today) {
  const [y, m, d] = date.split('-').map(Number);
  const w = '日月火水木金土'[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${date.slice(0, 4) === today.slice(0, 4) ? '' : `${y}/`}${m}/${d}（${w}）`;
}

// 保存された種類のうち、知っているものを決まった順に。
const known = (kinds) => KINDS.filter((k) => k.key && Array.isArray(kinds) && kinds.includes(k.key)).map((k) => k.key);
const oldComments = (list) => list.map((c, idx) => ({ ...c, idx, kinds: known(c.kinds) }));
const reply = (c) => ({ id: c.id, name: c.author.name, text: c.text, ts: c.createdAt, kinds: known(c.attributes), canEdit: c.canEdit, canDelete: c.canDelete });

// → [{ key, date, member: { key, label }, goals: [項目], items: [項目] }]。日付の新しい順、同じ日は名簿の順。
//   項目(アプリ): { key, src: 'app', id, text, shared, comments, … }
//   項目(以前):   { key, src: 'old', reflId, field, text, shared: true, comments(元の添字 idx つき), … }
export function buildDays({ board, old, roster }) {
  const byId = new Map(roster.map((m) => [m.id, m]));
  const order = new Map(roster.map((m, i) => [m.fullName, i]));
  const labels = new Map(roster.map((m) => [m.fullName, m.displayName ?? m.fullName]));
  const days = new Map();
  const dayOf = (memberKey, label, date) => {
    const key = `${date}|${memberKey}`;
    if (!days.has(key)) days.set(key, { key, date, member: { key: memberKey, label }, goals: [], items: [] });
    return days.get(key);
  };
  const add = (list, day, item) => list.push({ ...item, key: `${day.key}|${item.src}:${item.id ?? `${item.reflId}:${item.field}`}` });
  // 名簿の人は記録のキー(fullName)で、以前の分と同じ日にまとめる。
  const appDay = (userId, name, date) => {
    const m = byId.get(String(userId));
    return m ? dayOf(m.fullName, labels.get(m.fullName), date) : dayOf(`user:${userId}`, name || '名前なし', date);
  };

  for (const g of board?.goals ?? []) {
    const day = appDay(g.userId, '', g.date);
    add(day.goals, day, { src: 'app', id: g.id, text: g.text, shared: g.shared, comments: g.comments.map(reply) });
  }
  for (const i of board?.items ?? []) {
    for (const userId of i.userIds) {
      const day = appDay(userId, userId === i.author.userId ? i.author.name : '', i.date);
      add(day.items, day, {
        src: 'app', id: i.id, text: i.text, shared: i.shared || i.kind === 'comment', author: i.author.name,
        tag: i.kind === 'comment' ? 'コメント' : '', kinds: known(i.attributes), speed: null,
        canEdit: i.author.userId === board.me, canDelete: i.canDelete, comments: i.comments.map(reply),
      });
    }
  }
  for (const [name, b] of Object.entries(old.byMember)) {
    const label = labels.get(name) ?? name;
    const put = (field, e, extra) => {
      const day = dayOf(name, label, jstYmd(e.dateMs));
      add(field === 'goal' ? day.goals : day.items, day,
        { src: 'old', reflId: e.reflId, field, text: e.text, shared: true, comments: oldComments(e.comments), ...extra });
    };
    for (const g of b.goals) put('goal', g, { done: g.done });
    const item = (tag, e) => ({ author: label, tag, kinds: known(e.kinds), speed: e.speed ?? null, canEdit: true });
    for (const e of b.issues) put('issue', e, item('課題', e));
    for (const e of Object.values(b.discoveriesByBin).flat()) put('discovery', e, item('発見', e));
  }
  const rank = (d) => order.get(d.member.key) ?? order.size;
  return [...days.values()].sort((a, b) => (a.date === b.date ? rank(a) - rank(b) : a.date < b.date ? 1 : -1));
}

// 部員と種類で絞る。種類を選んだときは、当てはまるもののある日だけ。
//   反省: 反省か、付いたコメントのどれかが当てはまれば、コメントごと出す。目標: 当てはまるコメントだけを残す。
export function filterDays(days, { member = null, kind = '' } = {}) {
  const own = days.filter((d) => !member || d.member.key === member);
  if (!kind) return own;
  const has = (x) => x.kinds.includes(kind);
  return own.map((d) => ({
    ...d,
    goals: d.goals.map((g) => ({ ...g, comments: g.comments.filter(has) })),
    items: d.items.filter((i) => has(i) || i.comments.some(has)),
  })).filter((d) => d.items.length || d.goals.some((g) => g.comments.length));
}

// 反省を書く日の候補(新しい順)と、はじめに選んでおく日。
//   候補: 今日まで のカレンダーの日・自分の記録がある日・今日。
//   はじめ: 見ている日 → 直近 14 日の最後の練習日 → 今日(アプリの「反省を書く」と同じ)。
export function noteDates({ calendar, days, today, current }) {
  const practiced = [...calendar.map((d) => d.date), ...days.map((d) => d.date)].filter((d) => d <= today);
  const dates = [...new Set([...practiced, today])].sort().reverse();
  const from = jstYmd(Date.parse(`${today}T00:00:00+09:00`) - 14 * 86_400_000);
  const recent = practiced.filter((d) => d >= from).sort().at(-1);
  return { dates, initial: dates.includes(current) ? current : recent ?? today };
}

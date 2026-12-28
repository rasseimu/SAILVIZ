// server/routes/reflectionFeed.js
// アプリ向け API のうち反省の一覧(018)。自分に来ているコメントと、自分で書いた反省を時系列に返す。
//   GET /api/me/reflection-feed?attribute=rig|upwind|reach|downwind|tactics&cursor=&limit=  → { items, nextCursor }
// 含めるもの: 自分がメンションされたコメント、メンションの無い自分のコメント、自分の note。
// 並びは書いた時刻の新しい順(同じ時刻は id の降順)。limit は既定 30・上限 100。cursor は前の応答の nextCursor(createdAt と id の組)。続きが無ければ null。
// group=day(022)を付けると、書いた順でなく練習日の新しい順(同じ日は書いた時刻の新しい順)に並べ、1 件に practiceDate(YYYY-MM-DD)を足す。
//   practiceDate = 練習日の日付。note は選んだ日。どちらも無ければ、海上の時刻か書いた時刻の JST の日付。付けない従来の応答は変わらない。
// attribute は保存値だけで絞る。風軸・航跡の計算はしない(走りは作成時に保存した値)。
// 除くもの: 今は対象を読めないコメント(practiceAccess.js)、ブロックした人のコメントと、ブロックした人がアップロードした動画へのコメント(練習日の一覧と同じ)。
// 1 件は routes/comments.js のコメント 1 件の形に、day: { id, orgId, date } | null と race: { id, name } | null を足したもの。
// day は移る先の練習日(note・レース記録・練習日の無い動画は null)。race は、消えた・読めない・ブロックした人が作ったときは null。
// 所属する全部の組織の分を返す(表示中の組織では絞らない)。
// 未ログイン・共有ログインは 401。エラーは { error: { code, message } }。
import { send } from './http.js';
import { err } from './jsonApi.js';
import { createCommentJson } from './comments.js';
import { createRaceReadable } from '../raceAccess.js';
import { COMMENT_ATTRIBUTES } from '../domain/comments.js';
import { blockedOf } from '../blocking.js';
import { isYmd } from '../domain/goals.js';
import { jstDate } from '../repos/practiceDayFor.js';

const PATH = '/api/me/reflection-feed';
const LIMIT_DEFAULT = 30;
const LIMIT_MAX = 100;
const BATCH = 100; // 1 回に DB から読む候補の数

const cursorOf = (c) => `${c.createdAt}:${c.id}`;
const parseCursor = (s) => {
  const m = /^(\d{1,15}):(.{1,200})$/.exec(s);
  return m ? { createdAt: Number(m[1]), id: m[2] } : null;
};

// group=day の続きの印は、日付も持つ('YYYY-MM-DD:createdAt:id')。
const parseDayCursor = (s) => {
  const rest = parseCursor(s.slice(11));
  return rest && s[10] === ':' && isYmd(s.slice(0, 10)) ? { date: s.slice(0, 10), ...rest } : null;
};
const newerFirst = (a, b) => (a < b ? 1 : a > b ? -1 : 0);
// 日付の新しい順 → 書いた時刻の新しい順 → id の降順。
const byDay = (a, b) => newerFirst(a.date, b.date) || b.createdAt - a.createdAt || newerFirst(a.id, b.id);

// キーごとに 1 回だけ fn を呼ぶ(リクエストの中の使い捨て)。
const memo = (fn) => {
  const cache = new Map();
  return (key, ...args) => {
    if (!cache.has(key)) cache.set(key, fn(key, ...args));
    return cache.get(key);
  };
};

export function createReflectionFeedRoute({ comments, access, accounts, races = null }) {
  const jsonFor = accounts ? createCommentJson(accounts) : null;
  const canReadRaceOf = createRaceReadable(races);

  return async function reflectionFeedRoute(req, res, ctx) {
    if (ctx.path !== PATH || ctx.method !== 'GET') return false;
    if (!comments || !access || !accounts) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
    const subject = ctx.getSubject();
    if (subject?.orgForbidden) { err(res, 403, 'org_forbidden', '所属していない組織です'); return true; }
    const me = subject?.kind === 'user' ? subject : null;
    if (!me) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }

    const q = new URL(req.url, 'http://localhost').searchParams;
    const invalid = (message) => { err(res, 422, 'invalid_input', message); return true; };
    const attribute = q.get('attribute') || null;
    if (attribute != null && !COMMENT_ATTRIBUTES.includes(attribute)) return invalid(`attribute は ${COMMENT_ATTRIBUTES.join('・')} のどれかにしてください`);
    const rawLimit = q.get('limit') || String(LIMIT_DEFAULT);
    if (!/^[1-9]\d*$/.test(rawLimit)) return invalid('limit は 1 以上の整数にしてください');
    const limit = Math.min(Number(rawLimit), LIMIT_MAX);
    const rawCursor = q.get('cursor') || null;
    const group = q.get('group') || null;
    if (group != null && group !== 'day') return invalid('group は day だけです');
    let before = rawCursor == null ? null : (group ? parseDayCursor : parseCursor)(rawCursor);
    if (rawCursor != null && !before) return invalid('cursor が不正です');

    const blocked = blockedOf(ctx);
    // 対象を読めるか(コメント API と同じ access.target)。同じ対象は 1 回だけ調べる。
    const readable = memo((key, c) => !!access.target(subject, c.targetType, c.targetId));
    const visible = (c) => !blocked.has(c.authorUserId)
      && readable(`${c.targetType}:${c.targetId}`, c)
      && !(c.targetType === 'video' && blocked.has(access.video(subject, c.targetId)?.uploaderUserId));

    // ---- 移る先 ----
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
    const raceOf = memo((id) => {
      const race = races?.get(id) ?? null;
      return race && canReadRaceOf(me, race) && !blocked.has(race.createdByUserId) ? { id: race.id, name: race.name } : null;
    });
    const dayFor = (c) => dayOfTarget(`${c.targetType}:${c.targetId}`, c);
    const practiceDateOf = (c) => c.practiceDate ?? dayFor(c)?.date ?? jstDate(c.atMs ?? c.createdAt);

    // ---- 並べる ----
    let page; let nextCursor;
    if (group) {
      // 日付は対象から決まり DB の並びでは切れないので、本人の分を全部読んでから並べる。
      const all = [];
      for (let from = null; ;) {
        const batch = comments.listFeed({ userId: me.userId, attribute, before: from, limit: BATCH });
        for (const c of batch) if (visible(c)) all.push({ c, date: practiceDateOf(c), createdAt: c.createdAt, id: c.id });
        if (batch.length < BATCH) break;
        const last = batch[batch.length - 1];
        from = { createdAt: last.createdAt, id: last.id };
      }
      const rest = all.sort(byDay).filter((x) => !before || byDay(before, x) < 0);
      const shown = rest.slice(0, limit);
      page = shown.map((x) => x.c);
      nextCursor = rest.length > limit ? `${shown[limit - 1].date}:${cursorOf(shown[limit - 1])}` : null;
    } else {
      // 読めない分を落としながら、limit + 1 件たまる(続きがある)か尽きるまで読む。
      const found = [];
      for (;;) {
        const batch = comments.listFeed({ userId: me.userId, attribute, before, limit: BATCH });
        for (const c of batch) {
          if (visible(c)) found.push(c);
          if (found.length > limit) break;
        }
        if (found.length > limit || batch.length < BATCH) break;
        const last = batch[batch.length - 1];
        before = { createdAt: last.createdAt, id: last.id };
      }
      page = found.slice(0, limit);
      nextCursor = found.length > limit ? cursorOf(page[page.length - 1]) : null;
    }

    const { toJson } = jsonFor(subject);
    send(res, 200, {
      items: page.map((c) => {
        const day = dayFor(c);
        return {
          ...toJson(c),
          ...(group ? { practiceDate: practiceDateOf(c) } : {}),
          day: day ? { id: day.id, orgId: day.org_id ?? null, date: day.date } : null,
          race: c.raceId == null ? null : raceOf(c.raceId),
        };
      }),
      nextCursor,
    });
    return true;
  };
}

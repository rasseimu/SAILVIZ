// server/domain/raceScoring.js
// 1 日に何本も行うレース(019)の区切りの検証と、着順・総合ポイントの計算(純関数。DB・HTTP・時刻に触れない)。
//
//   点数  低得点方式(RRS 付則 A)。1 着 1 点・2 着 2 点…。DNF・DNS・OCS・DSQ は参加艇数 + 1 点。同着は、分け合う順位の点の平均(A7)
//   総合  全レースの点の合計の小さい順。カットレース(discards)が 1 なら、艇ごとにいちばん悪い 1 レースを除く
//         (同じ点なら早いレースを除く。A2.1)。レースが 1 本だけのときは除かない
//   同点  除いたレース以外の点を良い順に並べて比べる(A8.1)→ 最後のレース、その前のレース…の点(A8.2。除いたレースも使う)→ それでも同じなら同順位
//   フィニッシュ  区切りのゴールの時刻(goalAt)までに線を通っていない艇は DNF
import { raceWindow, validateFinishLine } from './race.js';

export const ROUND_CODES = ['DNF', 'DNS', 'OCS', 'UFD', 'BFD', 'DSQ']; // この並びが、順位の無い艇の並び順
export const ROUNDS_MAX = 20;
export const DISCARDS_MAX = 1;
const CODES_MAX = 1000;
// 区切る前からある 1 本だけのレースを、区切りの形で返すときの ID(保存していない)。
export const SINGLE_ROUND_ID = 'single';

const bad = (message) => ({ ok: false, message });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---- 入力の検証 ----

// PUT /api/races/:id/rounds の { rounds: [{ id?, startsAt, goalAt, startLine?, finishLine, firstFinishAt?, codes? }] }。早い順で、重ならないこと。空なら区切りをやめる。
//   firstFinishAt: 「1 着ゴール」の時刻(startsAt < x <= goalAt。null で消す)。codes: { entryId: 記号 }(そのレースの記号をこの内容にする)。
//   どちらも送ったときだけ結果に持たせる(無いキーは、前の値を残す。古いアプリで直しても消えない)。
export function validateRounds(body, race) {
  if (!isObj(body) || !Array.isArray(body.rounds)) return bad('rounds は配列にしてください');
  if (body.rounds.length > ROUNDS_MAX) return bad(`rounds は ${ROUNDS_MAX} 件までです`);
  const w = raceWindow(race);
  const value = [];
  const ids = new Set();
  let prevGoal = null;
  for (const [i, r] of body.rounds.entries()) {
    const label = `${i + 1}レース目`;
    if (!isObj(r)) return bad(`${label}の形が正しくありません`);
    if (r.id != null) {
      if (typeof r.id !== 'string' || r.id.length < 1 || r.id.length > 200) return bad('id は文字列にしてください');
      if (ids.has(r.id)) return bad('id が重なっています');
      ids.add(r.id);
    }
    if (!Number.isSafeInteger(r.startsAt) || !Number.isSafeInteger(r.goalAt)) return bad(`${label}の startsAt・goalAt は epoch ms の整数にしてください`);
    if (r.startsAt < w.from || r.goalAt > w.to) return bad(`${label}がレースの日の時間の外にあります`);
    if (r.goalAt <= r.startsAt) return bad(`${label}のゴールは、スタートよりあとにしてください`);
    if (prevGoal !== null && r.startsAt < prevGoal) return bad(`${label}のスタートは、前のレースのゴールよりあとにしてください`);
    let startLine = null;
    if (r.startLine != null) {
      const s = validateFinishLine(r.startLine);
      if (!s.ok) return bad(`${label}の${s.message.replace('finishLine', 'startLine')}`);
      startLine = s.value;
    }
    const f = validateFinishLine(r.finishLine);
    if (!f.ok) return bad(`${label}の${f.message}`);
    const item = { id: r.id ?? null, startsAt: r.startsAt, goalAt: r.goalAt, startLine, finishLine: f.value };
    if (r.firstFinishAt !== undefined) {
      const t = r.firstFinishAt;
      if (t !== null && !(Number.isSafeInteger(t) && t > r.startsAt && t <= r.goalAt)) {
        return bad(`${label}の firstFinishAt は、スタートよりあと、ゴールまでの epoch ms(整数)にしてください`);
      }
      item.firstFinishAt = t;
    }
    if (r.codes !== undefined) {
      const c = validateCodes(r.codes);
      if (!c.ok) return bad(`${label}の${c.message}`);
      item.codes = c.value;
    }
    value.push(item);
    prevGoal = r.goalAt;
  }
  return { ok: true, value };
}

// { entryId: 記号 }。ここは形だけを見る。そのレースの参加でない ID は、呼び出し側が捨てる。
function validateCodes(v) {
  if (!isObj(v)) return bad('codes はオブジェクトにしてください');
  const entries = Object.entries(v);
  if (entries.length > CODES_MAX) return bad(`codes は ${CODES_MAX} 件までです`);
  for (const [id, code] of entries) {
    if (id.length < 1 || id.length > 200) return bad('codes のキーは参加の ID にしてください');
    if (!ROUND_CODES.includes(code)) return bad(`codes の記号は ${ROUND_CODES.join('・')} のどれかにしてください`);
  }
  return { ok: true, value: Object.fromEntries(entries) };
}

// POST /api/races/:id/rounds/lines の { rounds: [{ startsAt, firstFinishAt|null, goalAt }] }(区切る前の下書き。並びや重なりは問わない)。
export function validateLineRounds(body, race) {
  if (!isObj(body) || !Array.isArray(body.rounds)) return bad('rounds は配列にしてください');
  if (body.rounds.length > ROUNDS_MAX) return bad(`rounds は ${ROUNDS_MAX} 件までです`);
  const w = raceWindow(race);
  const value = [];
  for (const [i, r] of body.rounds.entries()) {
    const label = `${i + 1}レース目`;
    if (!isObj(r) || !Number.isSafeInteger(r.startsAt) || !Number.isSafeInteger(r.goalAt)) return bad(`${label}の startsAt・goalAt は epoch ms の整数にしてください`);
    if (r.startsAt < w.from || r.goalAt > w.to || r.goalAt <= r.startsAt) return bad(`${label}の時刻がレースの時間の中にありません`);
    const t = r.firstFinishAt ?? null;
    if (t !== null && !(Number.isSafeInteger(t) && t > r.startsAt && t <= r.goalAt)) return bad(`${label}の firstFinishAt が正しくありません`);
    value.push({ startsAt: r.startsAt, firstFinishAt: t, goalAt: r.goalAt });
  }
  return { ok: true, value };
}

// PUT /api/races/:id/discards の { discards: 0 | 1 }
export function validateDiscards(body) {
  if (!isObj(body) || !Number.isInteger(body.discards) || body.discards < 0 || body.discards > DISCARDS_MAX) {
    return bad('discards は 0 か 1 にしてください');
  }
  return { ok: true, value: { discards: body.discards } };
}

// PUT /api/races/:id/rounds/:roundId/results/:entryId。
//   { code: 'DNF'|'DNS'|'OCS'|'DSQ' }  記号を付ける(着順の時刻は変えない)
//   { code: null }                      航跡のとおりに戻す(手入力の時刻も消して、計算し直す)
//   { finishedMs }                      フィニッシュの時刻を手で入れる(記号は消える)。区切りの時間の中だけ
export function validateRoundResult(body, round) {
  if (!isObj(body) || (body.code === undefined) === (body.finishedMs === undefined)) return bad('code か finishedMs のどちらか 1 つを送ってください');
  if (body.code !== undefined) {
    if (body.code !== null && !ROUND_CODES.includes(body.code)) return bad(`code は ${ROUND_CODES.join('・')} のどれかか null にしてください`);
    return { ok: true, value: { code: body.code } };
  }
  const t = body.finishedMs;
  if (!Number.isSafeInteger(t) || t <= round.startsAt || t > round.goalAt) return bad('finishedMs は、そのレースのスタートからゴールまでの epoch ms(整数)にしてください');
  return { ok: true, value: { finishedMs: t } };
}

// ---- 着順 ----

const cmpId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// 1 レースの着順。entries は参加の全艇 [{ entryId, joinedAt }]、resultOf(entryId) は { finishedMs, finishSource, code } か null。
// 戻り値は着順の [{ entryId, rank, points, code, codeSource, finishedMs, finishSource, elapsedMs, gapMs }](順位の無い艇は最後で rank null)。
// codeSource: manual = 運営が付けた記号、auto = 線を通っていないので DNF。
export function scoreRound(round, entries, resultOf) {
  const rows = entries.map((e) => {
    const r = resultOf(e.entryId) ?? {};
    const finishedMs = r.finishedMs != null && r.finishedMs <= round.goalAt ? r.finishedMs : null;
    return {
      entryId: e.entryId, joinedAt: e.joinedAt, finishedMs, finishSource: finishedMs == null ? null : r.finishSource ?? null,
      code: r.code ?? (finishedMs == null ? 'DNF' : null), codeSource: r.code ? 'manual' : finishedMs == null ? 'auto' : null,
    };
  });
  const done = rows.filter((r) => !r.code).sort((a, b) => a.finishedMs - b.finishedMs || a.joinedAt - b.joinedAt || cmpId(a.entryId, b.entryId));
  const rest = rows.filter((r) => r.code).sort((a, b) => ROUND_CODES.indexOf(a.code) - ROUND_CODES.indexOf(b.code) || a.joinedAt - b.joinedAt || cmpId(a.entryId, b.entryId));
  const out = [];
  for (let i = 0; i < done.length;) {
    let j = i;
    while (j < done.length && done[j].finishedMs === done[i].finishedMs) j++;
    // i+1 位〜j 位を分け合う。
    for (let k = i; k < j; k++) {
      out.push({ ...done[k], rank: i + 1, points: (i + 1 + j) / 2, elapsedMs: done[k].finishedMs - round.startsAt, gapMs: done[k].finishedMs - done[0].finishedMs });
    }
    i = j;
  }
  for (const r of rest) out.push({ ...r, rank: null, points: entries.length + 1, elapsedMs: null, gapMs: null });
  return out.map(({ joinedAt, ...r }) => r);
}

// ---- 総合 ----

const compareArrays = (a, b) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
};

// scored は scoreRound の戻り値を、レースの順に並べた配列。
// 戻り値は総合の順の [{ entryId, rank, total, cells: [{ points, rank, code, discarded }] }](cells はレースの順)。
export function standings(scored, entries, discards = 0) {
  if (!scored.length) return [];
  const byEntry = scored.map((rows) => new Map(rows.map((r) => [r.entryId, r])));
  const rows = entries.map((e) => {
    const cells = byEntry.map((m) => {
      const r = m.get(e.entryId);
      return { points: r.points, rank: r.rank, code: r.code, discarded: false };
    });
    if (discards > 0 && cells.length > 1) {
      let worst = 0;
      cells.forEach((c, i) => { if (c.points > cells[worst].points) worst = i; });
      cells[worst].discarded = true;
    }
    const kept = cells.filter((c) => !c.discarded).map((c) => c.points);
    return { entryId: e.entryId, joinedAt: e.joinedAt, total: kept.reduce((a, b) => a + b, 0), cells, best: kept.sort((a, b) => a - b), last: cells.map((c) => c.points).reverse() };
  });
  const cmp = (a, b) => a.total - b.total || compareArrays(a.best, b.best) || compareArrays(a.last, b.last);
  rows.sort((a, b) => cmp(a, b) || a.joinedAt - b.joinedAt || cmpId(a.entryId, b.entryId));
  let rank = 0;
  return rows.map((r, i) => {
    if (i === 0 || cmp(rows[i - 1], r) !== 0) rank = i + 1;
    return { entryId: r.entryId, rank, total: r.total, cells: r.cells };
  });
}

// server/domain/raceOps.js
// レース運営(020)の状態(state)の形の検証と、運営でない人に見せる形(純関数。DB・HTTP・時刻に触れない)。
// 進行そのもの(旗・秒読み・遷移)はアプリが持つ。ここは形・長さ・このレースの参加かどうかだけを見る(遷移の正しさは調べない)。
//   { v:1, phase, n, prep, startAt, dAt, xUp, marked:[entryId], barred:[entryId], hold, ashore, topAt, raised:['V','L'],
//     config:{leadS,dWaitMin,limitMin}, races:[{n,startsAt,firstFinishAt,goalAt,prep,codes:{entryId:記号}}], log:[{t,text,sound}] }
// 時刻はすべて epoch ms(サーバーの時計)。艇は番号ではなく参加の ID。log は新しい順(先頭が新しい)。
import { ROUND_CODES, ROUNDS_MAX } from './raceScoring.js';

export const OPS_STATE_MAX_BYTES = 64 * 1024;
export const OPS_LOG_MAX = 200;
export const OPS_ENTRIES_MAX = 1000; // marked・barred・codes に書ける参加の数
export const OPS_PHASES = ['shore', 'shoreD', 'water', 'running', 'recall', 'hold', 'done'];
export const OPS_PREPS = ['P', 'U', 'B'];
export const OPS_HOLDS = ['', 'AP', 'AP+H', 'AP+A', 'N', 'N+H', 'N+A'];
const RAISED = ['V', 'L'];
const TEXT_MAX = 100;
const SOUND_MAX = 40;
const N_MAX = 99;
const MAX_EPOCH_MS = 4_102_444_800_000; // 2100-01-01
const CONFIG_DEFAULT = { leadS: 60, dWaitMin: 30, limitMin: 75 };
const CONFIG_MAX = { leadS: 3600, dWaitMin: 240, limitMin: 600 };

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const epoch = (v) => Number.isSafeInteger(v) && v >= 0 && v <= MAX_EPOCH_MS;

class Invalid extends Error {}
const need = (cond, message) => { if (!cond) throw new Invalid(message); };
// 無いキーは初期値。あるのに型が違うものは通さない。
const opt = (v, ok, def, message) => {
  if (v === undefined) return def;
  need(ok(v), message);
  return v;
};

// 参加の ID の配列。このレースの参加だけを、重ねずに残す。
const entryList = (v, entryIds, label) => {
  if (v === undefined) return [];
  need(Array.isArray(v) && v.length <= OPS_ENTRIES_MAX && v.every((x) => typeof x === 'string'), `${label} は参加の ID の配列にしてください`);
  return [...new Set(v)].filter((id) => entryIds.has(id));
};

const codesOf = (v, entryIds) => {
  if (v === undefined) return {};
  need(isObj(v) && Object.keys(v).length <= OPS_ENTRIES_MAX, 'races の codes はオブジェクトにしてください');
  const out = {};
  for (const [id, code] of Object.entries(v)) {
    need(ROUND_CODES.includes(code), `codes の記号は ${ROUND_CODES.join('・')} のどれかにしてください`);
    if (entryIds.has(id)) out[id] = code;
  }
  return out;
};

const raceOf = (r, entryIds) => {
  need(isObj(r), 'races の形が正しくありません');
  need(intIn(r.n, 1, N_MAX), 'races の n は 1〜99 にしてください');
  need(epoch(r.startsAt) && epoch(r.goalAt), 'races の startsAt・goalAt は epoch ms の整数にしてください');
  const firstFinishAt = r.firstFinishAt === undefined ? null : r.firstFinishAt;
  need(firstFinishAt === null || epoch(firstFinishAt), 'races の firstFinishAt は epoch ms か null にしてください');
  const prep = opt(r.prep, (x) => OPS_PREPS.includes(x), 'U', 'races の prep は P・U・B のどれかにしてください');
  return { n: r.n, startsAt: r.startsAt, firstFinishAt, goalAt: r.goalAt, prep, codes: codesOf(r.codes, entryIds) };
};

const logOf = (r) => {
  need(isObj(r), 'log の形が正しくありません');
  need(epoch(r.t), 'log の t は epoch ms の整数にしてください');
  need(typeof r.text === 'string' && r.text.length >= 1 && r.text.length <= TEXT_MAX, `log の text は 1〜${TEXT_MAX} 字にしてください`);
  const sound = opt(r.sound, (x) => typeof x === 'string' && x.length <= SOUND_MAX, '', `log の sound は ${SOUND_MAX} 字までにしてください`);
  return { t: r.t, text: r.text, sound };
};

const configOf = (v) => {
  if (v === undefined) return { ...CONFIG_DEFAULT };
  need(isObj(v), 'config はオブジェクトにしてください');
  return Object.fromEntries(Object.keys(CONFIG_DEFAULT).map((k) => [
    k, opt(v[k], (x) => intIn(x, 0, CONFIG_MAX[k]), CONFIG_DEFAULT[k], `config の ${k} が正しくありません`),
  ]));
};

// state を検証して、知らないキーを捨てた形にする(キーの並びは常に同じ。同じ内容の再送を文字列で比べるため)。
// entryIds はこのレースの参加の ID の Set。戻り値は { ok:true, value } か { ok:false, message, tooLarge? }。
export function validateOpsState(state, entryIds) {
  if (!isObj(state)) return { ok: false, message: 'state はオブジェクトにしてください' };
  if (Buffer.byteLength(JSON.stringify(state), 'utf8') > OPS_STATE_MAX_BYTES) return { ok: false, message: 'state が大きすぎます', tooLarge: true };
  try {
    need(state.v === undefined || state.v === 1, 'state の v は 1 にしてください');
    need(OPS_PHASES.includes(state.phase), `phase は ${OPS_PHASES.join('・')} のどれかにしてください`);
    need(intIn(state.n, 1, N_MAX), 'n は 1〜99 にしてください');
    const raised = opt(state.raised, (x) => Array.isArray(x) && x.every((k) => RAISED.includes(k)), [], 'raised は V・L の配列にしてください');
    const races = opt(state.races, (x) => Array.isArray(x) && x.length <= ROUNDS_MAX, [], `races は ${ROUNDS_MAX} 件までの配列にしてください`);
    const log = opt(state.log, Array.isArray, [], 'log は配列にしてください');
    const value = {
      v: 1,
      phase: state.phase,
      n: state.n,
      prep: opt(state.prep, (x) => OPS_PREPS.includes(x), 'U', 'prep は P・U・B のどれかにしてください'),
      startAt: opt(state.startAt, epoch, 0, 'startAt は epoch ms の整数にしてください'),
      dAt: opt(state.dAt, epoch, 0, 'dAt は epoch ms の整数にしてください'),
      xUp: opt(state.xUp, (x) => typeof x === 'boolean', false, 'xUp は true か false にしてください'),
      marked: entryList(state.marked, entryIds, 'marked'),
      barred: entryList(state.barred, entryIds, 'barred'),
      hold: opt(state.hold, (x) => OPS_HOLDS.includes(x), '', 'hold が正しくありません'),
      ashore: opt(state.ashore, (x) => typeof x === 'boolean', false, 'ashore は true か false にしてください'),
      topAt: opt(state.topAt, (x) => x === null || epoch(x), null, 'topAt は epoch ms か null にしてください'),
      raised: [...new Set(raised)],
      config: configOf(state.config),
      races: races.map((r) => raceOf(r, entryIds)),
      log: log.slice(0, OPS_LOG_MAX).map(logOf),
    };
    return { ok: true, value };
  } catch (e) {
    if (e instanceof Invalid) return { ok: false, message: e.message };
    throw e;
  }
}

// 運営でない人(選手・見ているだけ)に見せる形。旗とスタートまでの時間は出し、信号の記録・個別の艇の扱い(記号)は出さない。
export function publicOpsState(state) {
  if (!state) return null;
  const { log, marked, barred, races, ...rest } = state;
  return { ...rest, races: (races ?? []).map(({ codes, ...r }) => r) };
}

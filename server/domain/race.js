// server/domain/race.js
// レース(016)の規則と入力検証(純関数。DB・HTTP・時刻に触れない)。
// 検証の戻り値は { ok:true, value } または { ok:false, message }(domain/goals.js と同じ形)。
//
//   状態        raceStatus: now < startsAt → upcoming、endedAt があるか startsAt + 12 時間を過ぎた → ended、それ以外 live
//   読める      canReadRace(全体公開はログインした全員、組織限定はその組織の部員とレースの運営。通報・レース API が共有する 1 か所)
//   管理できる  canManageRace(作成者か、主催組織の管理者)
//   フィニッシュ finishCrossingMs(startsAt 以後に、まず線分から 300 m 以上離れてから、航跡の隣り合う 2 点が線分と最初に交わる時刻を、2 点の間で線形補間。
//               スタートとフィニッシュが同じ線でも、スタートの通過をフィニッシュにしない)
//   旋回        detectTurns(進行方向の変化を同じ向きに積み、30 秒以内に 330°以上 = turn360、60 秒以内に 690°以上 = turn720)。
//               analyzeTrack は、点が 2 万を超えたら間引いてから detectTurns に渡す(フィニッシュは全部の点で見る)
//   結果の並び  rankResults(フィニッシュの早い順。同時刻は同順位。無い艇は最後で順位 null)
// 速度は m/s のまま扱う。GPS から推定した値(フィニッシュ・旋回)は source 'auto' で区別する。
import { haversineMeters } from '../../src/gps.js';
import { isMemberOfOrg } from './policy.js';
import { displayNameFor } from './displayName.js';

export const RACE_VISIBILITIES = ['org', 'public'];
export const PENALTY_KINDS = ['turn360', 'turn720', 'other'];
export const RACE_MAX_MS = 12 * 3600 * 1000; // 終了の操作が無いレースは、開始からこの時間で終わったことにする(1 日通して録るので、1 日分)
export const RACE_PRE_MS = 30 * 60 * 1000; // 開始の前に、位置を出してよい時間
export const RACE_NAME_MAX = 100;
export const RACE_VENUE_MAX = 100;
export const RACE_CLASS_MAX = 40;
export const BOAT_NO_MAX = 20;
export const DISPLAY_NAME_MAX = 40;
export const LIVE_POINTS_MAX = 200; // POST /live の 1 回の点数
export const LIVE_POINTS_PER_ENTRY_MAX = 80_000; // 1 艇に溜める点の上限(12 時間 1 秒おきの約 2 倍)
export const TRACK_POINTS_MAX = 1500; // 1 艇の航跡の最大点数(間引く)
export const TURN_MIN_SPEED_MPS = 0.5; // これより遅い区間は旋回の判定に使わない
export const TURN_POINTS_MAX = 20_000; // 旋回の検出に使う点の最大数(間引く。記録の点の数に上限が無いので、計算の時間を抑える)
export const TURN360 = { kind: 'turn360', degrees: 330, windowMs: 30_000 };
export const TURN720 = { kind: 'turn720', degrees: 690, windowMs: 60_000 };
export const CANCELLED_MATCH_MS = 5000; // 取り消し済みの自動ペナルティと同じ旋回とみなす時刻の差
export const FIRST_FINISH_LEAD_MS = 10_000; // 「1 着ゴール」を押すのが遅れても 1 着の艇が漏れないように、押した時刻のこれだけ前から通過を見る(020)

const MAX_EPOCH_MS = 4_102_444_800_000; // 2100-01-01
const bad = (message) => ({ ok: false, message });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isUser = (s) => !!s && s.kind === 'user' && s.userId != null && !s.orgForbidden;
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

// ---- 状態・時間 ----

// race は { startsAt, endedAt }。開始の時刻ちょうどから live、startsAt + 12 時間ちょうどまで live(過ぎたら ended)。
export function raceStatus(race, now) {
  if (now < race.startsAt) return 'upcoming';
  if (race.endedAt != null || now > race.startsAt + RACE_MAX_MS) return 'ended';
  return 'live';
}

// 位置を出してよい範囲 { from, to }(開始の 30 分前から終了まで)。終了は endedAt、無ければ開始 + 12 時間。
export function raceWindow(race) {
  return { from: race.startsAt - RACE_PRE_MS, to: race.endedAt ?? race.startsAt + RACE_MAX_MS };
}

// ---- 読める・管理できる ----

// 全体公開はログインした全員、組織限定はその組織の部員。レースの運営に登録された人(isCommittee。020)は、部員でなくても読める。
// 知らない公開範囲は拒否(運営を除く)。race は { visibility, orgId }。
export function canReadRace(subject, race, { isCommittee = false } = {}) {
  if (!race || !isUser(subject)) return false;
  if (isCommittee || race.visibility === 'public') return true;
  return race.visibility === 'org' && isMemberOfOrg(subject, race.orgId);
}

// 編集・終了・結果の手入力・ペナルティの追加と取り消し・削除ができるのは、作成者か主催組織の管理者(isOrgAdmin は呼び出し側が名簿で調べる)。
// 読めること(canReadRace)は呼び出し側が先に確かめる。
export function canManageRace(subject, race, { isOrgAdmin = false } = {}) {
  if (!race || !isUser(subject)) return false;
  if (race.createdByUserId != null && race.createdByUserId === subject.userId) return true;
  return race.orgId != null && !!isOrgAdmin;
}

// 艇の表示名。displayName が null(未設定)ならアカウント名、'' なら出さない(艇番号だけ)。
export function entryName({ displayName, userId, accountName }) {
  if (displayName == null) return displayNameFor({ id: userId, name: accountName });
  return displayName === '' ? null : displayName;
}

// LIKE の % _ \ をエスケープする(ESCAPE '\' と組で使う)。
export const escapeLike = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`);

// ---- 入力の検証 ----

const textOrNull = (v, label, max) => {
  if (v === null) return { ok: true, value: null };
  if (typeof v !== 'string') return bad(`${label} は文字列か null にしてください`);
  const t = v.trim();
  if (t.length > max) return bad(`${label} は ${max} 字までにしてください`);
  return { ok: true, value: t === '' ? null : t };
};
const raceNameOf = (v) => {
  const t = typeof v === 'string' ? v.trim() : '';
  return !t || t.length > RACE_NAME_MAX ? bad(`name は 1〜${RACE_NAME_MAX} 字にしてください`) : { ok: true, value: t };
};
const validStartsAt = (v) => Number.isSafeInteger(v) && v >= 0 && v <= MAX_EPOCH_MS;

// [[lat,lon],[lat,lon]](同じ点でない)。正規化した配列を返す。
export function validateFinishLine(v) {
  if (!Array.isArray(v) || v.length !== 2) return bad('finishLine は [[lat,lon],[lat,lon]] にしてください');
  const pts = [];
  for (const p of v) {
    if (!Array.isArray(p) || p.length !== 2 || !finite(p[0]) || !finite(p[1]) || Math.abs(p[0]) > 90 || Math.abs(p[1]) > 180) {
      return bad('finishLine は [[lat,lon],[lat,lon]] にしてください(緯度 ±90・経度 ±180 の範囲)');
    }
    pts.push([p[0], p[1]]);
  }
  if (pts[0][0] === pts[1][0] && pts[0][1] === pts[1][1]) return bad('finishLine の 2 点は別の場所にしてください');
  return { ok: true, value: pts };
}

// venueLat・venueLon は両方そろえるか、両方 null。両方送ったときだけ返す(片方だけは不可)。
function venuePosition(body) {
  const { venueLat: lat, venueLon: lon } = body;
  if (lat === undefined && lon === undefined) return { ok: true, value: undefined };
  if (lat === undefined || lon === undefined || (lat === null) !== (lon === null)) return bad('venueLat と venueLon は両方そろえて送ってください');
  if (lat === null) return { ok: true, value: { venueLat: null, venueLon: null } };
  if (!finite(lat) || !finite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return bad('venueLat・venueLon は緯度 ±90・経度 ±180 の範囲の数にしてください');
  return { ok: true, value: { venueLat: lat, venueLon: lon } };
}

// POST /api/races。name・startsAt・visibility は必須。
export function validateRaceCreate(body) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  const name = raceNameOf(body.name);
  if (!name.ok) return name;
  if (!validStartsAt(body.startsAt)) return bad('startsAt は開始時刻(epoch ms の整数)にしてください');
  if (!RACE_VISIBILITIES.includes(body.visibility)) return bad(`visibility は ${RACE_VISIBILITIES.join('・')} のどちらかにしてください`);
  const venue = body.venue === undefined ? { ok: true, value: null } : textOrNull(body.venue, 'venue', RACE_VENUE_MAX);
  if (!venue.ok) return venue;
  const className = body.className === undefined ? { ok: true, value: null } : textOrNull(body.className, 'className', RACE_CLASS_MAX);
  if (!className.ok) return className;
  const pos = venuePosition(body);
  if (!pos.ok) return pos;
  let finishLine = null;
  if (body.finishLine !== undefined && body.finishLine !== null) {
    const f = validateFinishLine(body.finishLine);
    if (!f.ok) return f;
    finishLine = f.value;
  }
  return {
    ok: true,
    value: {
      name: name.value, startsAt: body.startsAt, visibility: body.visibility, venue: venue.value, className: className.value,
      venueLat: pos.value?.venueLat ?? null, venueLon: pos.value?.venueLon ?? null, finishLine,
    },
  };
}

// PATCH /api/races/:id。送ったキーだけ検証する(visibility は送ってもよいが、変えられるかは呼び出し側が見る)。空の更新は不可。
export function validateRacePatch(body) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  const value = {};
  if (body.name !== undefined) { const r = raceNameOf(body.name); if (!r.ok) return r; value.name = r.value; }
  if (body.startsAt !== undefined) {
    if (!validStartsAt(body.startsAt)) return bad('startsAt は開始時刻(epoch ms の整数)にしてください');
    value.startsAt = body.startsAt;
  }
  if (body.visibility !== undefined) {
    if (!RACE_VISIBILITIES.includes(body.visibility)) return bad(`visibility は ${RACE_VISIBILITIES.join('・')} のどちらかにしてください`);
    value.visibility = body.visibility;
  }
  if (body.venue !== undefined) { const r = textOrNull(body.venue, 'venue', RACE_VENUE_MAX); if (!r.ok) return r; value.venue = r.value; }
  if (body.className !== undefined) { const r = textOrNull(body.className, 'className', RACE_CLASS_MAX); if (!r.ok) return r; value.className = r.value; }
  const pos = venuePosition(body);
  if (!pos.ok) return pos;
  if (pos.value) Object.assign(value, pos.value);
  if (body.finishLine !== undefined) {
    if (body.finishLine === null) value.finishLine = null;
    else { const f = validateFinishLine(body.finishLine); if (!f.ok) return f; value.finishLine = f.value; }
  }
  if (!Object.keys(value).length) return bad('更新する項目がありません');
  return { ok: true, value };
}

const boatNoOf = (v) => {
  const t = typeof v === 'string' ? v.trim() : '';
  return !t || t.length > BOAT_NO_MAX ? bad(`boatNo は 1〜${BOAT_NO_MAX} 字の文字列にしてください`) : { ok: true, value: t };
};
// null = アカウント名を使う、'' = 出さない(艇番号だけ)、それ以外は表示名。
const displayNameOf = (v) => {
  if (v === null) return { ok: true, value: null };
  if (typeof v !== 'string') return bad('displayName は文字列か null にしてください');
  const t = v.trim();
  return t.length > DISPLAY_NAME_MAX ? bad(`displayName は ${DISPLAY_NAME_MAX} 字までにしてください`) : { ok: true, value: t };
};

// POST /api/races/:id/entries。boatNo は必須。displayName は省略・null でアカウント名。
export function validateEntryCreate(body) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  const boatNo = boatNoOf(body.boatNo);
  if (!boatNo.ok) return boatNo;
  const dn = body.displayName === undefined ? { ok: true, value: null } : displayNameOf(body.displayName);
  if (!dn.ok) return dn;
  return { ok: true, value: { boatNo: boatNo.value, displayName: dn.value } };
}

// PATCH /api/races/:id/entries/me。送ったキーだけ。sessionId は null で外す。空の更新は不可。
export function validateEntryPatch(body) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  const value = {};
  if (body.boatNo !== undefined) { const r = boatNoOf(body.boatNo); if (!r.ok) return r; value.boatNo = r.value; }
  if (body.displayName !== undefined) { const r = displayNameOf(body.displayName); if (!r.ok) return r; value.displayName = r.value; }
  if (body.sessionId !== undefined) {
    if (body.sessionId !== null && (typeof body.sessionId !== 'string' || body.sessionId.length < 1 || body.sessionId.length > 200)) {
      return bad('sessionId は文字列か null にしてください');
    }
    value.sessionId = body.sessionId;
  }
  if (!Object.keys(value).length) return bad('更新する項目がありません');
  return { ok: true, value };
}

// POST /api/races/:id/live。points は 1〜200 点。1 点でも不正なら全体を不可。speed は m/s(無ければ null)。
export function validateLivePoints(body) {
  if (!isObj(body) || !Array.isArray(body.points) || body.points.length < 1) return bad('points は 1 点以上の配列にしてください');
  if (body.points.length > LIVE_POINTS_MAX) return bad(`points は 1 回に ${LIVE_POINTS_MAX} 点までです`);
  const out = [];
  for (const p of body.points) {
    if (!isObj(p) || !Number.isSafeInteger(p.t) || p.t < 0 || !finite(p.lat) || !finite(p.lon) || Math.abs(p.lat) > 90 || Math.abs(p.lon) > 180) {
      return bad('points の各点は { t(epoch ms の整数), lat, lon, speed } にしてください');
    }
    if (p.speed != null && (!finite(p.speed) || p.speed < 0 || p.speed > 100)) return bad('speed は 0〜100 m/s の数か null にしてください');
    out.push({ t: p.t, lat: p.lat, lon: p.lon, speed: p.speed ?? null });
  }
  return { ok: true, value: out };
}

// PUT /api/races/:id/entries/:entryId/finish。finishedMs は必須(null = フィニッシュなし)。開始から 12 時間以内。
export function validateFinish(body, race) {
  if (!isObj(body) || body.finishedMs === undefined) return bad('finishedMs(epoch ms の整数か null)を送ってください');
  if (body.finishedMs === null) return { ok: true, value: { finishedMs: null } };
  const v = body.finishedMs;
  if (!Number.isSafeInteger(v) || v < race.startsAt || v > race.startsAt + RACE_MAX_MS) {
    return bad('finishedMs は開始から 12 時間以内の epoch ms(整数)にしてください');
  }
  return { ok: true, value: { finishedMs: v } };
}

// POST /api/races/:id/penalties。t は省略か null で時刻なし。
export function validatePenalty(body, race) {
  if (!isObj(body)) return bad('本文は JSON オブジェクトにしてください');
  if (typeof body.entryId !== 'string' || body.entryId.length < 1 || body.entryId.length > 200) return bad('entryId は文字列にしてください');
  if (!PENALTY_KINDS.includes(body.kind)) return bad(`kind は ${PENALTY_KINDS.join('・')} のどれかにしてください`);
  let t = null;
  if (body.t !== undefined && body.t !== null) {
    const w = raceWindow({ startsAt: race.startsAt, endedAt: null });
    if (!Number.isSafeInteger(body.t) || body.t < w.from || body.t > w.to) return bad('t はレースの時間内の epoch ms(整数)にしてください');
    t = body.t;
  }
  return { ok: true, value: { entryId: body.entryId, kind: body.kind, t } };
}

// POST /api/races/:id/videos
export function validateVideoShare(body) {
  if (!isObj(body) || typeof body.videoId !== 'string' || body.videoId.length < 1 || body.videoId.length > 200) return bad('videoId は文字列にしてください');
  return { ok: true, value: { videoId: body.videoId } };
}

// ---- 航跡 ----

// 時刻の昇順にして、時刻・緯度・経度が数でない点と、同じ時刻の 2 点目以降を除く。
export function cleanPoints(points) {
  const ok = (Array.isArray(points) ? points : []).filter((p) => p && finite(p.t) && finite(p.lat) && finite(p.lon));
  ok.sort((a, b) => a.t - b.t);
  return ok.filter((p, i) => i === 0 || p.t !== ok[i - 1].t);
}

// 点列を最大 max 点に間引く(最初と最後は残す。等間隔の添字)。
export function thinPoints(points, max = TRACK_POINTS_MAX) {
  const n = points.length;
  if (n <= max || max < 2) return n <= max ? points : points.slice(0, max);
  const out = [];
  for (let i = 0; i < max; i++) out.push(points[Math.round((i * (n - 1)) / (max - 1))]);
  return out;
}

// ---- フィニッシュ ----

const R_EARTH_M = 6371000;
const rad = (d) => (d * Math.PI) / 180;

// フィニッシュの通過とみなすには、startsAt 以後に、線分からこの距離(m)以上離れた点があったあとであること。
// スタートとフィニッシュが同じ線のレースで、スタートの通過をフィニッシュにしないため。
export const FINISH_ARM_DISTANCE_M = 300;

// 航跡の隣り合う 2 点が線分 line [[lat,lon],[lat,lon]] と交わる時刻(epoch ms の整数)のうち、startsAt 以後で最初のもの。
// 交わった位置を 2 点の間の時刻へ線形補間する(境界上も交わりとみなす)。交わらなければ null。
// startsAt 以後の点のどれかが線分から minAwayM 以上(点から線分までの距離)離れるまでの交わりは数えない。minAwayM が 0 以下なら、離れる条件を付けない。
// 距離の近似は線分の中点を原点にした平面(レースの大きさなら十分)。
export function finishCrossingMs(points, line, startsAt, { minAwayM = FINISH_ARM_DISTANCE_M } = {}) {
  if (!Array.isArray(line) || line.length !== 2) return null;
  const pts = cleanPoints(points);
  const lat0 = (line[0][0] + line[1][0]) / 2;
  const lon0 = (line[0][1] + line[1][1]) / 2;
  const kx = Math.cos(rad(lat0)) * R_EARTH_M * (Math.PI / 180);
  const ky = R_EARTH_M * (Math.PI / 180);
  const xy = (lat, lon) => ({ x: (lon - lon0) * kx, y: (lat - lat0) * ky });
  const q1 = xy(line[0][0], line[0][1]);
  const q2 = xy(line[1][0], line[1][1]);
  const wx = q2.x - q1.x; const wy = q2.y - q1.y;
  const len2 = wx * wx + wy * wy;
  // 点から線分までの距離(m)。端の外側は端までの距離。
  const distToLine = (b) => {
    const u = len2 > 0 ? Math.min(1, Math.max(0, ((b.x - q1.x) * wx + (b.y - q1.y) * wy) / len2)) : 0;
    return Math.hypot(b.x - (q1.x + u * wx), b.y - (q1.y + u * wy));
  };
  const EPS = 1e-9;
  let armed = !(minAwayM > 0);
  let prev = null;
  for (const p of pts) {
    const b = xy(p.lat, p.lon);
    if (prev && armed) {
      const rx = b.x - prev.xy.x; const ry = b.y - prev.xy.y;
      const denom = rx * wy - ry * wx;
      if (Math.abs(denom) > 1e-12) {
        const ax = q1.x - prev.xy.x; const ay = q1.y - prev.xy.y;
        const s = (ax * wy - ay * wx) / denom; // 航跡の 2 点の間のどこか(0〜1)
        const u = (ax * ry - ay * rx) / denom; // 線分のどこか(0〜1)
        if (s >= -EPS && s <= 1 + EPS && u >= -EPS && u <= 1 + EPS) {
          const t = Math.round(prev.t + Math.min(1, Math.max(0, s)) * (p.t - prev.t));
          if (t >= startsAt) return t;
        }
      }
    }
    if (!armed && p.t >= startsAt && distToLine(b) >= minAwayM) armed = true; // この点より前の交わりは数えない。次の区間から数える
    prev = { t: p.t, xy: b };
  }
  return null;
}

// ---- 旋回 ----

function bearingDeg(a, b) {
  const p1 = rad(a.lat); const p2 = rad(b.lat); const dl = rad(b.lon - a.lon);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}
// 方位の差を (-180, 180] に収める。
const turnDelta = (d) => { let x = ((d % 360) + 360) % 360; if (x > 180) x -= 360; return x; };

// 方位の変化の累計(巻き戻さない角度 h)を持つ標本。速度 0.5 m/s 未満の区間は標本にしない。
// 標本の時刻・位置は、その区間の終わりの点。
function headingSamples(points) {
  const out = [];
  let last = null; let h = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]; const b = points[i];
    const dt = b.t - a.t;
    if (!(dt > 0) || haversineMeters(a, b) / (dt / 1000) < TURN_MIN_SPEED_MPS) continue;
    const heading = bearingDeg(a, b);
    if (last !== null) h += turnDelta(heading - last);
    last = heading;
    out.push({ t: b.t, lat: b.lat, lon: b.lon, h });
  }
  return out;
}

// 標本の列から、spec(degrees 以上を windowMs 以内)に当たる旋回を時刻順に探す(重ならない。blocked の区間とも重ならない)。
// 戻り値は [{ from, to }](標本の添字。to が旋回の終わり)。
// blocked は時刻順で重ならない区間(この関数の戻り値)。添字を進めながら見るので、旋回が多くても前の区間を見直さない。
function findSpans(samples, spec, blocked = []) {
  const spans = [];
  let lastEnd = 0;
  let next = 0; // blocked のうち、j より前に終わっていない最初の区間
  let blockedEnd = 0; // j より前に終わった区間の終わり
  for (let j = 1; j < samples.length; j++) {
    while (next < blocked.length && blocked[next].to < j) blockedEnd = blocked[next++].to;
    if (next < blocked.length && j > blocked[next].from) continue; // 別の旋回の途中
    const lo = Math.max(lastEnd, blockedEnd);
    for (let k = j - 1; k >= lo; k--) {
      if (samples[j].t - samples[k].t > spec.windowMs) break;
      if (Math.abs(samples[j].h - samples[k].h) >= spec.degrees) { spans.push({ from: k, to: j }); lastEnd = j; break; }
    }
  }
  return spans;
}

// 点列(時刻順)から旋回を探す。[{ kind: 'turn360'|'turn720', t, lat, lon }](終わりの点の時刻・位置。時刻順)。
// 720 を先に探し、その区間の中の 360 は数えない(二重に数えない)。
export function detectTurns(points) {
  const samples = headingSamples(cleanPoints(points));
  const spans720 = findSpans(samples, TURN720);
  const spans360 = findSpans(samples, TURN360, spans720);
  const ev = (kind) => (s) => ({ kind, t: samples[s.to].t, lat: samples[s.to].lat, lon: samples[s.to].lon });
  return [...spans720.map(ev('turn720')), ...spans360.map(ev('turn360'))].sort((a, b) => a.t - b.t);
}

// 1 艇の航跡から、フィニッシュ時刻と旋回を求める。endsAt はレースの終わり(旋回を見る範囲の上限)。
// 旋回は、開始(startsAt)から、フィニッシュした時刻(無ければ endsAt)までだけ見る(スタート前・フィニッシュ後の旋回は罰ではない)。
// finishFrom・minAwayM は、線を通ったとみなす時刻の下限と、線から離れる条件(1 着ゴールの時刻があるレースで変える。020)。
// 戻り値 { finishedMs: number | null, turns: [{ kind, t, lat, lon }] }。
export function analyzeTrack({ points, startsAt, endsAt, finishLine = null, finishFrom = startsAt, minAwayM = FINISH_ARM_DISTANCE_M }) {
  const pts = cleanPoints(points);
  const finishedMs = finishLine ? finishCrossingMs(pts, finishLine, finishFrom, { minAwayM }) : null;
  const upTo = finishedMs ?? endsAt;
  const turns = detectTurns(thinPoints(pts.filter((p) => p.t >= startsAt && p.t <= upTo), TURN_POINTS_MAX));
  return { finishedMs, turns };
}

// ---- 結果の並び ----

// entries: [{ entryId, boatNo, name, finishedMs, penaltyCount, joinedAt }]。
// フィニッシュのある艇を早い順(同時刻は同順位 1・1・3)、無い艇は最後で rank null(参加の早い順)。
export function rankResults(entries, startsAt) {
  const cmpId = (a, b) => (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0);
  const done = entries.filter((e) => e.finishedMs != null)
    .sort((a, b) => a.finishedMs - b.finishedMs || a.joinedAt - b.joinedAt || cmpId(a, b));
  const rest = entries.filter((e) => e.finishedMs == null).sort((a, b) => a.joinedAt - b.joinedAt || cmpId(a, b));
  const first = done.length ? done[0].finishedMs : null;
  let rank = 0;
  const rows = done.map((e, i) => {
    if (i === 0 || e.finishedMs !== done[i - 1].finishedMs) rank = i + 1;
    return {
      entryId: e.entryId, rank, boatNo: e.boatNo, name: e.name, finishedMs: e.finishedMs,
      elapsedMs: e.finishedMs - startsAt, gapMs: e.finishedMs - first, penaltyCount: e.penaltyCount,
    };
  });
  for (const e of rest) {
    rows.push({
      entryId: e.entryId, rank: null, boatNo: e.boatNo, name: e.name, finishedMs: null,
      elapsedMs: null, gapMs: null, penaltyCount: e.penaltyCount,
    });
  }
  return rows;
}

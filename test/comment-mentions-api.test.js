// test/comment-mentions-api.test.js — コメントのメンション・属性・時刻・レース(POST・PATCH・mention-candidates・共有リンク・note)。合成データのみ。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, clock, T0 } from './helpers/apiHarness.js';

let h;
before(async () => { if (!skip) h = await startApi(); });
after(async () => { if (h) await h.close(); });

const DEG = 1 / 111195;
const orgH = (org) => ({ 'x-sailviz-org': org.id });
const post = (u, body, headers, t = h) => t.call('POST', '/api/comments', u?.tok, body, headers);
const patch = (u, id, body, headers) => h.call('PATCH', `/api/comments/${id}`, u?.tok, body, headers);
const del = (u, id, headers) => h.call('DELETE', `/api/comments/${id}`, u?.tok, undefined, headers);
const candidates = (u, type, id, headers) => h.call('GET', `/api/comments/mention-candidates?targetType=${type}&targetId=${encodeURIComponent(id)}`, u?.tok, undefined, headers);
const json = async (r, status = 200) => { assert.equal(r.status, status, await r.clone().text()); return r.json(); };
const count = (table, t = h) => Number(t.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
const stored = (id, t = h) => ({ ...t.db.prepare('SELECT at_ms, attributes, race_id FROM comments WHERE id = ?').get(id) });
const mentionRows = (id) => h.db.prepare('SELECT user_id FROM comment_mentions WHERE comment_id = ? ORDER BY rowid').all(id).map((r) => r.user_id);
const M = (...us) => us.map((u) => ({ userId: u.user.id, name: u.user.name }));

let vseq = 0;
const mkVideo = (org, uploader, over = {}, t = h) => {
  vseq += 1;
  return t.videos.create({
    id: `mvid_${vseq}`, orgId: org.id, practiceDate: '2026-10-26', uploaderUserId: uploader.user.id, originalName: `m${vseq}.mov`,
    recordedAt: T0, durationS: 600, sizeBytes: 100, storage: 'r2', r2Key: `videos/${org.id}/m${vseq}.mp4`, status: 'ready', createdAt: 0, ...over,
  });
};

// legs [{sec, hdg, turn?}] で走る航跡に、記録の点列を差し替える。windDeg は手動の風軸(既定は北風。null = なし = タックから推定)。
// turn: true のレグは始めと終わりの 4 秒を遅くする(切り返しの失速)。返り値は点列。
function putTrack(t, sessionId, legs, { windDeg = 0, exclusions = [] } = {}) {
  const points = [];
  let lat = 35.3, lon = 139.48, s = 0;
  for (const leg of legs) {
    for (let j = 0; j < leg.sec; j++) {
      const speed = leg.turn && (j < 4 || j >= leg.sec - 4) ? 1 : 3;
      const r = leg.hdg * Math.PI / 180;
      lat += speed * Math.cos(r) * DEG; lon += speed * Math.sin(r) * DEG / Math.cos(35.3 * Math.PI / 180);
      points.push({ t: T0 + s * 1000, lat, lon, speed, bearing: null, accuracy: 4 }); s++;
    }
  }
  const range = { start: points[0].t, end: points.at(-1).t };
  const overrides = windDeg == null ? [] : [{ ...range, manualDeg: windDeg }];
  t.db.prepare("UPDATE tracks SET points = ?, t_range = ?, view = json_set(view, '$.windAxisOverrides', json(?), '$.maneuverExclusions', json(?)) WHERE session_id = ?")
    .run(JSON.stringify(points), JSON.stringify(range), JSON.stringify(overrides), JSON.stringify(exclusions), sessionId);
  return points;
}
const UP = [{ sec: 600, hdg: 45 }];
const DOWN = [{ sec: 600, hdg: 160 }];
const REACH = [{ sec: 600, hdg: 90 }];
const UPDOWN = [{ sec: 300, hdg: 45 }, { sec: 300, hdg: 160 }];

// 組織(a が管理者、b・c が部員)と、その日の記録。specs = [{ by, legs, ...記録の項目 }]。
async function scene(specs = [{ legs: UPDOWN }], t = h) {
  const a = t.mkUser(); const b = t.mkUser(); const c = t.mkUser(); const out = t.mkUser();
  const org = t.mkOrg(a, b, c);
  const who = { a, b, c, out };
  const ids = [];
  let pdId;
  for (const [i, { by = 'a', legs = UPDOWN, ...extra }] of specs.entries()) {
    const { s, fin } = await t.recordFull(who[by], { visibility: 'org', boatNo: String(4000 + i), ...extra }, orgH(org));
    putTrack(t, s.id, legs);
    ids.push(s.id);
    pdId = fin.attachedTo.id;
  }
  return { ...who, org, hd: orgH(org), pdId, ids };
}

// ---- メンション ----

test('POST: メンションを付けると mentions に名前つきで返る。重複は 1 つ。自分も指せる', { skip }, async () => {
  const { a, b, c, hd, pdId } = await scene();
  const r = await json(await post(a, { targetType: 'day', targetId: pdId, text: '@b @c', mentions: [b.user.id, c.user.id, b.user.id, a.user.id] }, hd), 201);
  assert.deepEqual(r.mentions, M(b, c, a));
  assert.equal(r.atMs, null); assert.deepEqual(r.attributes, []); assert.equal(r.raceId, null);
  assert.deepEqual(mentionRows(r.id), [b.user.id, c.user.id, a.user.id]);
  // 一覧にも同じ形で出る
  const list = (await json(await h.call('GET', `/api/comments?dayId=${pdId}`, b.tok, undefined, hd))).comments;
  assert.deepEqual(list.find((x) => x.id === r.id).mentions, M(b, c, a));
  assert.deepEqual(list.find((x) => x.id === r.id).attributes, []);
});

test('POST: 読めない部員のメンション(別の部員の private な記録)は 422 で何も保存しない', { skip }, async () => {
  const { a, b, hd, ids } = await scene([{ legs: UP, visibility: 'private' }]);
  const before = [count('comments'), count('comment_mentions')];
  const r = await post(a, { targetType: 'session', targetId: ids[0], text: '@b 見て', mentions: [a.user.id, b.user.id] }, hd);
  assert.equal(r.status, 422);
  assert.equal((await r.json()).error.code, 'invalid_input');
  assert.deepEqual([count('comments'), count('comment_mentions')], before);
  await json(await post(a, { targetType: 'session', targetId: ids[0], text: '自分へ', mentions: [a.user.id] }, hd), 201);
});

test('POST: 練習日・動画は組織の外の人を、個人の練習日はほかの人を指せない。いない人・退会した人も 422', { skip }, async () => {
  const { a, b, out, org, hd, pdId } = await scene();
  const v = mkVideo(org, a);
  const gone = h.mkUser();
  h.accounts.linkMember({ orgId: org.id, userId: gone.user.id, rosterId: null, now: clock });
  h.accounts.markUserDeleted(gone.user.id, clock);
  const before = count('comments');
  for (const body of [
    { targetType: 'day', targetId: pdId, mentions: [out.user.id] },
    { targetType: 'video', targetId: v.id, positionMs: 0, mentions: [out.user.id] },
    { targetType: 'day', targetId: pdId, mentions: ['no-such-user'] },
    { targetType: 'day', targetId: pdId, mentions: [gone.user.id] },
  ]) assert.equal((await post(a, { text: 'x', ...body }, hd)).status, 422, JSON.stringify(body));
  const solo = h.mkUser();
  const { fin } = await h.recordFull(solo, { visibility: 'public' });
  // 組織の無い対象は候補が空なので、自分も指せない
  for (const uid of [b.user.id, solo.user.id]) {
    assert.equal((await post(solo, { targetType: 'day', targetId: fin.attachedTo.id, text: 'x', mentions: [uid] })).status, 422);
  }
  assert.equal(count('comments'), before);
});

test('POST・PATCH: 宛先は候補と同じ規則(対象の組織の部員で、読めて、ブロックしていない。書く人も部員)', { skip }, async () => {
  const { a, b, c, out, org, hd, ids } = await scene([{ legs: UP, visibility: 'public' }]);
  const target = { targetType: 'session', targetId: ids[0], text: 'x' };
  const before = count('comments');
  // 公開の記録は組織の外の人にも読めるが、部員でないので指せない
  assert.equal((await post(a, { ...target, mentions: [out.user.id] }, hd)).status, 422);
  // 組織の外の人は、部員を指せない
  assert.equal((await post(out, { ...target, mentions: [a.user.id] })).status, 422);
  assert.equal((await post(out, { ...target, mentions: [out.user.id] })).status, 422);
  const cm = await json(await post(b, { ...target, mentions: [c.user.id] }, hd), 201);
  // ブロックした人は指せない(候補にも出ない)
  await json(await h.call('POST', '/api/blocks', b.tok, { targetType: 'video', targetId: mkVideo(org, a).id }, hd), 201);
  const list = (await json(await candidates(b, 'session', ids[0], hd))).candidates.map((x) => x.userId);
  assert.deepEqual(list.sort(), [b.user.id, c.user.id].sort());
  assert.equal((await post(b, { ...target, mentions: [a.user.id] }, hd)).status, 422);
  assert.equal((await patch(b, cm.id, { mentions: [c.user.id, a.user.id] }, hd)).status, 422);
  assert.equal((await patch(b, cm.id, { mentions: [c.user.id, out.user.id] }, hd)).status, 422);
  assert.deepEqual(mentionRows(cm.id), [c.user.id]);
  assert.equal(count('comments'), before + 1);
});

test('POST: mentions・attributes・atMs の形が不正なら 422 で何も保存しない', { skip }, async () => {
  const { a, b, org, hd, pdId, ids } = await scene();
  const v = mkVideo(org, a);
  const before = count('comments');
  const day = { targetType: 'day', targetId: pdId, text: 'x' };
  for (const over of [
    { mentions: b.user.id }, { mentions: [1] }, { mentions: [''] }, { mentions: Array.from({ length: 21 }, (_, i) => `u${i}`) },
    { attributes: 'rig' }, { attributes: ['rig', 'wind'] }, { attributes: [1] }, { attributes: {} },
    { atMs: -1 }, { atMs: 1.5 }, { atMs: '100' }, { atMs: 2 ** 60 },
  ]) assert.equal((await post(a, { ...day, ...over }, hd)).status, 422, JSON.stringify(over));
  assert.equal((await post(a, { targetType: 'video', targetId: v.id, positionMs: 0, text: 'x', atMs: T0 }, hd)).status, 422);
  assert.equal(count('comments'), before);
  // null は付けなかったことにする
  await json(await post(a, { ...day, atMs: null, mentions: null, attributes: null }, hd), 201);
  await json(await post(a, { targetType: 'session', targetId: ids[0], text: 'x', atMs: T0, mentions: [] }, hd), 201);
});

test('POST: 属性は重複を除いて rig・upwind・reach・downwind・tactics の順で保存する', { skip }, async () => {
  const { a, hd, pdId } = await scene();
  const r = await json(await post(a, { targetType: 'day', targetId: pdId, text: 'x', attributes: ['tactics', 'rig', 'tactics'] }, hd), 201);
  assert.deepEqual(r.attributes, ['rig', 'tactics']);
  assert.equal(stored(r.id).attributes, '["rig","tactics"]');
  const all = await json(await post(a, { targetType: 'day', targetId: pdId, text: 'x', attributes: ['tactics', 'downwind', 'reach', 'upwind', 'rig'] }, hd), 201);
  assert.deepEqual(all.attributes, ['rig', 'upwind', 'reach', 'downwind', 'tactics']);
  const edited = await json(await patch(a, r.id, { attributes: ['reach'] }, hd));
  assert.deepEqual(edited.attributes, ['reach']);
});

// ---- 走りの判定 ----

test('POST: 記録のコメントは、その時刻の走りを属性にする(上り・下り)。選んだ属性と合わせて保存する', { skip }, async () => {
  const { a, hd, ids } = await scene();
  const at = async (sec, extra = {}) => json(await post(a, { targetType: 'session', targetId: ids[0], text: 'x', atMs: T0 + sec * 1000, ...extra }, hd), 201);
  const up = await at(100);
  assert.deepEqual(up.attributes, ['upwind']); assert.equal(up.atMs, T0 + 100_000);
  assert.deepEqual(stored(up.id), { at_ms: T0 + 100_000, attributes: '["upwind"]', race_id: null });
  assert.deepEqual((await at(450)).attributes, ['downwind']);
  assert.deepEqual((await at(100, { attributes: ['tactics', 'rig'] })).attributes, ['rig', 'upwind', 'tactics']);
  assert.deepEqual((await at(100, { attributes: ['upwind'] })).attributes, ['upwind']);
  // 航跡の外
  const off = await at(5000);
  assert.deepEqual(off.attributes, []); assert.equal(off.atMs, T0 + 5_000_000);
});

test('POST: 横風は reach。時刻なし(古いアプリ)は属性を付けない', { skip }, async () => {
  const { a, hd, pdId, ids } = await scene([{ legs: REACH }]);
  const r = await json(await post(a, { targetType: 'session', targetId: ids[0], text: 'x', atMs: T0 + 100_000, attributes: ['downwind', 'rig'] }, hd), 201);
  assert.deepEqual(r.attributes, ['rig', 'reach', 'downwind']);
  assert.equal(stored(r.id).attributes, '["rig","reach","downwind"]');
  const old = await json(await post(a, { targetType: 'day', targetId: pdId, text: 'x' }, hd), 201);
  assert.equal(old.atMs, null); assert.deepEqual(old.attributes, []);
});

test('POST: 手動の風軸が無ければタックから風向を推定する。地図の除外とマークを使う', { skip }, async () => {
  const BEAT = Array.from({ length: 6 }, (_, i) => ({ sec: 40, hdg: i % 2 ? 315 : 45, turn: true }));
  const legs = [...BEAT, { sec: 80, hdg: 90 }];
  const { a, hd, pdId, ids } = await scene([{ legs: UP }]);
  const points = putTrack(h, ids[0], legs, { windDeg: null });
  const at = async (sec) => (await json(await post(a, { targetType: 'session', targetId: ids[0], text: 'x', atMs: T0 + sec * 1000 }, hd), 201)).attributes;
  assert.deepEqual(await at(100), ['upwind']);
  assert.deepEqual(await at(280), ['reach']);
  putTrack(h, ids[0], legs, { windDeg: null, exclusions: [{ start: T0, end: T0 + 320_000 }] });
  assert.deepEqual(await at(280), []);
  putTrack(h, ids[0], legs, { windDeg: null });
  const marks = [40, 80, 120, 160, 200].map((i) => ({ lat: points[i].lat, lon: points[i].lon }));
  h.db.prepare("UPDATE practice_days SET web_state = json_set(COALESCE(web_state, '{}'), '$.marks', json(?)) WHERE id = ?").run(JSON.stringify(marks), pdId);
  assert.deepEqual(await at(280), []);
});

test('POST: 練習日のコメントは、読める艇(安全艇を除く)の多数決', { skip }, async () => {
  const { a, b, hd, pdId } = await scene([
    { legs: UP }, { legs: DOWN },
    { by: 'b', legs: DOWN, visibility: 'private' },
    { legs: UP, role: 'safety', boatNo: '', crew: [] },
    { legs: UP, role: 'safety', boatNo: '', crew: [] },
  ]);
  const at = async (u) => (await json(await post(u, { targetType: 'day', targetId: pdId, text: 'x', atMs: T0 + 100_000 }, hd), 201)).attributes;
  assert.deepEqual(await at(a), []); // 上り 1・下り 1 の同数(b の非公開は読めない。安全艇は数えない)
  assert.deepEqual(await at(b), ['downwind']); // b は自分の非公開も読める
});

test('POST: 動画の時刻は 撮影開始 + ずれ + 再生位置。撮影対象の艇の走り。対象が無いときは読める艇の多数決', { skip }, async () => {
  const { a, b, org, hd, ids } = await scene([{ legs: UP }, { legs: DOWN }, { legs: DOWN }, { by: 'b', legs: UP, visibility: 'private' }]);
  const vc = async (u, video, positionMs) => json(await post(u, { targetType: 'video', targetId: video.id, positionMs, text: 'x' }, hd), 201);
  const target = mkVideo(org, a, { recordedAt: T0 + 30_000, offsetMs: 20_000, targetSessionId: ids[0] });
  const r = await vc(a, target, 50_000);
  assert.equal(r.atMs, T0 + 100_000); assert.deepEqual(r.attributes, ['upwind']);
  assert.deepEqual((await vc(a, mkVideo(org, a), 100_000)).attributes, ['downwind']); // 上り 1・下り 2
  // 対象の艇の航跡の外
  assert.deepEqual((await vc(a, target, 900_000)).attributes, []);
});

test('POST: 撮影対象の艇が本人だけの公開でも、その艇の走りを使う。航跡が時刻に無ければ、多数決にせず属性なし', { skip }, async () => {
  const { a, b, c, org, hd, ids } = await scene([{ legs: DOWN, visibility: 'private' }, { by: 'b', legs: UP }, { by: 'c', legs: UP }]);
  const vc = async (u, video, positionMs) => json(await post(u, { targetType: 'video', targetId: video.id, positionMs, text: 'x' }, hd), 201);
  const filmed = mkVideo(org, b, { targetSessionId: ids[0] });
  for (const u of [a, b, c]) assert.deepEqual((await vc(u, filmed, 100_000)).attributes, ['downwind']);
  // 非公開の記録のほかの中身は、応答にも一覧にも出ない
  const r = await vc(b, filmed, 100_000);
  assert.equal(JSON.stringify(r).includes(ids[0]), false);
  // 撮影対象の艇の航跡を短くする(ほかの艇はその時刻にいる)
  putTrack(h, ids[0], [{ sec: 30, hdg: 160 }]);
  assert.deepEqual((await vc(b, filmed, 100_000)).attributes, []);
  // 未送信(確定していない)の記録が撮影対象でも、多数決にしない
  h.db.prepare("UPDATE rec_sessions SET status = 'receiving' WHERE id = ?").run(ids[0]);
  assert.deepEqual((await vc(b, filmed, 100_000)).attributes, []);
  // 撮影対象の記録がもう無ければ、対象なし(読める艇の多数決)
  assert.deepEqual((await vc(b, mkVideo(org, b, { targetSessionId: 'no-such-session' }), 100_000)).attributes, ['upwind']);
});

test('POST: 走りの判定が失敗しても 201(属性なし)', { skip }, async () => {
  const t = await startApi();
  const ce = console.error; console.error = () => {};
  try {
    const { a, hd, pdId, ids } = await scene([{ legs: UP }], t);
    t.sessions.marksOf = () => { throw new Error('判定の失敗'); };
    for (const body of [{ targetType: 'day', targetId: pdId }, { targetType: 'session', targetId: ids[0] }]) {
      const r = await json(await post(a, { ...body, text: 'x', atMs: T0 + 100_000, attributes: ['rig'] }, hd, t), 201);
      assert.deepEqual(r.attributes, ['rig']); assert.equal(r.atMs, T0 + 100_000);
    }
  } finally { console.error = ce; await t.close(); }
});

test('POST: 練習日の無い記録(レース記録)のコメントも判定できる', { skip }, async () => {
  const u = h.mkUser();
  const { s, fin } = await h.recordFull(u, { kind: 'race' });
  assert.equal(fin.attachedTo.type, 'raceRecord');
  putTrack(h, s.id, DOWN);
  const r = await json(await post(u, { targetType: 'session', targetId: s.id, text: 'x', atMs: T0 + 100_000 }), 201);
  assert.deepEqual(r.attributes, ['downwind']);
});

// ---- レース ----

const mkRace = (org, by, startsAt, sessionId, visibility = 'org') => {
  const race = h.races.insert({ name: 'テストレース', startsAt, venue: null, venueLat: null, venueLon: null, className: null, finishLine: null, visibility, orgId: org.id, createdByUserId: by.user.id, now: clock });
  const e = h.races.upsertEntry({ raceId: race.id, userId: by.user.id, boatNo: '4000', displayName: null, now: clock });
  h.races.setSession(e.id, sessionId);
  return race;
};

test('POST: 開催中のレースが 1 つに決まるときだけ raceId を保存する。レースを消すと NULL', { skip }, async () => {
  const { a, b, org, hd, pdId, ids } = await scene([{ legs: UP }, { by: 'b', legs: UP }]);
  const race = mkRace(org, a, T0 + 100_000, ids[0]);
  const at = async (targetType, targetId, sec) => json(await post(a, { targetType, targetId, text: 'x', atMs: T0 + sec * 1000 }, hd), 201);
  assert.equal((await at('session', ids[0], 99)).raceId, null); // 開始前
  assert.equal((await at('session', ids[0], 100)).raceId, race.id);
  assert.equal((await at('session', ids[1], 200)).raceId, null); // この艇は出ていない
  assert.equal((await at('day', pdId, 200)).raceId, race.id); // 練習日は読める記録すべてから
  const v = mkVideo(org, a, { targetSessionId: ids[0] });
  assert.equal((await json(await post(a, { targetType: 'video', targetId: v.id, positionMs: 200_000, text: 'x' }, hd), 201)).raceId, race.id);

  h.db.prepare('UPDATE races SET ended_at = ? WHERE id = ?').run(T0 + 300_000, race.id);
  assert.equal((await at('session', ids[0], 300)).raceId, race.id);
  assert.equal((await at('session', ids[0], 301)).raceId, null);

  const other = mkRace(org, b, T0, ids[1]);
  assert.equal((await at('day', pdId, 200)).raceId, null); // 2 つに当たる
  const kept = await at('session', ids[1], 200);
  assert.equal(kept.raceId, other.id);
  assert.equal((await h.call('DELETE', `/api/races/${other.id}`, b.tok, undefined, hd)).status, 204);
  assert.equal(stored(kept.id).race_id, null);
});

test('POST: レースの記録は本人だけの公開。ほかの部員の練習日・動画のコメントにも raceId が付く', { skip }, async () => {
  // アプリのレース参加と同じ: kind は practice、公開範囲は自分だけ
  const { a, b, org, hd, pdId, ids } = await scene([{ legs: UP, visibility: 'private' }, { by: 'b', legs: DOWN }]);
  const race = mkRace(org, a, T0, ids[0]);
  const day = await json(await post(b, { targetType: 'day', targetId: pdId, text: 'x', atMs: T0 + 100_000 }, hd), 201);
  assert.equal(day.raceId, race.id);
  assert.deepEqual(day.attributes, ['downwind']); // 走りは b が読める艇の多数決のまま
  const video = async (over) => json(await post(b, { targetType: 'video', targetId: mkVideo(org, b, over).id, positionMs: 100_000, text: 'x' }, hd), 201);
  const filmed = await video({ targetSessionId: ids[0] });
  assert.equal(filmed.raceId, race.id); assert.deepEqual(filmed.attributes, ['upwind']);
  assert.equal((await video({})).raceId, race.id); // 撮影対象の無い動画は、その日の記録すべてから
  assert.equal((await video({ targetSessionId: ids[1] })).raceId, null); // 撮影対象の艇がレースに出ていない
});

test('POST: 書いた人が読めないレースは保存しない。読めるレースが 1 つに決まれば保存する', { skip }, async () => {
  const { a, b, org, hd, pdId, ids } = await scene([{ legs: UP, visibility: 'private' }, { legs: UP }]);
  const other = h.mkOrg(h.mkUser(), a); // b はいない
  mkRace(other, a, T0, ids[0]);
  const at = async (u) => (await json(await post(u, { targetType: 'day', targetId: pdId, text: 'x', atMs: T0 + 100_000 }, hd), 201)).raceId;
  assert.equal(await at(b), null);
  const readable = mkRace(org, a, T0, ids[1]);
  assert.equal(await at(b), readable.id);
  assert.equal(await at(a), null); // a は両方読めるので決まらない
});

// ---- PATCH ----

test('PATCH: attributes・mentions は送ったキーだけ変える。本人だけ。読めない人の追加は 422 で何も変えない', { skip }, async () => {
  const { a, b, c, out, hd, pdId } = await scene();
  const cm = await json(await post(b, { targetType: 'day', targetId: pdId, text: '最初', tag: 'good', attributes: ['rig'], mentions: [a.user.id] }, hd), 201);

  let r = await json(await patch(b, cm.id, { attributes: ['tactics', 'downwind'] }, hd));
  assert.deepEqual(r.attributes, ['downwind', 'tactics']); assert.deepEqual(r.mentions, M(a)); assert.equal(r.text, '最初'); assert.equal(r.tag, 'good');
  r = await json(await patch(b, cm.id, { mentions: [c.user.id, c.user.id] }, hd));
  assert.deepEqual(r.mentions, M(c)); assert.deepEqual(r.attributes, ['downwind', 'tactics']);
  r = await json(await patch(b, cm.id, { text: '直した' }, hd));
  assert.deepEqual(r.mentions, M(c)); assert.deepEqual(r.attributes, ['downwind', 'tactics']);
  r = await json(await patch(b, cm.id, { mentions: [], attributes: [] }, hd));
  assert.deepEqual(r.mentions, []); assert.deepEqual(r.attributes, []); assert.deepEqual(mentionRows(cm.id), []);

  for (const bad of [{ text: '変わらない', mentions: [out.user.id] }, { text: '変わらない', attributes: ['x'] }, { mentions: null }, { attributes: null }]) {
    assert.equal((await patch(b, cm.id, bad, hd)).status, 422, JSON.stringify(bad));
  }
  assert.equal(h.db.prepare('SELECT text FROM comments WHERE id = ?').get(cm.id).text, '直した');
  assert.equal((await patch(a, cm.id, { mentions: [] }, hd)).status, 403);
});

test('PATCH: 前からの宛先が読めなくなっていても、そのまま残して直せる(新しく足すのは読める人だけ)', { skip }, async () => {
  const { a, b, c, org, hd, pdId } = await scene();
  const cm = await json(await post(a, { targetType: 'day', targetId: pdId, text: '@b', mentions: [b.user.id] }, hd), 201);
  h.accounts.unlinkMember(org.id, b.user.id);
  const r = await json(await patch(a, cm.id, { text: '直した', mentions: [b.user.id, c.user.id] }, hd));
  assert.deepEqual(r.mentions.map((m) => m.userId), [b.user.id, c.user.id]);
  await json(await patch(a, cm.id, { mentions: [c.user.id] }, hd));
  assert.equal((await patch(a, cm.id, { mentions: [b.user.id, c.user.id] }, hd)).status, 422);
});

// ---- 候補 ----

test('GET mention-candidates: 組織の部員のうち対象を読める人(自分を含む。ブロックした人は除く)', { skip }, async () => {
  const { a, b, c, out, org, hd, pdId, ids } = await scene([{ legs: UP, visibility: 'private' }, { legs: UP, visibility: 'public' }]);
  const names = async (u, type, id, headers = hd) => (await json(await candidates(u, type, id, headers))).candidates;
  const sorted = (xs) => [...xs].sort((x, y) => x.userId.localeCompare(y.userId));
  assert.deepEqual(sorted(await names(b, 'day', pdId)), sorted(M(a, b, c)));
  const v = mkVideo(org, a);
  assert.deepEqual(sorted(await names(b, 'video', v.id)), sorted(M(a, b, c)));
  assert.deepEqual(await names(a, 'session', ids[0]), M(a)); // 非公開は持ち主だけ
  await json(await h.call('POST', '/api/blocks', b.tok, { targetType: 'video', targetId: v.id }, hd), 201); // a をブロック
  assert.deepEqual(sorted(await names(b, 'day', pdId)), sorted(M(b, c)));
  assert.equal((await candidates(b, 'session', ids[0], hd)).status, 404);
  assert.equal((await candidates(out, 'day', pdId)).status, 404);
  assert.equal((await candidates(a, 'day', 'no-such-day', hd)).status, 404);
  // 組織の外の人には、公開の記録でも部員の一覧を出さない
  assert.deepEqual(await names(out, 'session', ids[1], {}), []);
  assert.equal((await candidates(null, 'day', pdId)).status, 401);
  for (const q of ['', 'targetType=note&targetId=x', 'targetType=day', 'targetType=race&targetId=x']) {
    assert.equal((await h.call('GET', `/api/comments/mention-candidates?${q}`, a.tok, undefined, hd)).status, 422, q);
  }
});

test('GET mention-candidates: 組織の無い練習日は空', { skip }, async () => {
  const solo = h.mkUser();
  const { fin } = await h.recordFull(solo, { visibility: 'private' });
  assert.deepEqual(await json(await candidates(solo, 'day', fin.attachedTo.id)), { candidates: [] });
});

// ---- note(反省ページで書いた反省) ----

test('note: targetId なしで書ける。対象は本人、組織は無し', { skip }, async () => {
  const { a, hd } = await scene();
  const r = await json(await post(a, { targetType: 'note', text: '反省', attributes: ['rig'] }, hd), 201);
  assert.equal(r.targetType, 'note'); assert.equal(r.targetId, a.user.id); assert.equal(r.atMs, null); assert.deepEqual(r.attributes, ['rig']);
  assert.deepEqual(r.mentions, []); assert.equal(r.canEdit, true); assert.equal(r.canDelete, true);
  assert.equal(h.db.prepare('SELECT org_id FROM comments WHERE id = ?').get(r.id).org_id, null);
  await json(await post(a, { targetType: 'note', targetId: a.user.id, text: '反省2', mentions: [], positionMs: null, tag: null }, hd), 201);
});

test('note: 本人以外の targetId・mentions・positionMs・tag・atMs は 422', { skip }, async () => {
  const { a, b, hd } = await scene();
  const before = count('comments');
  for (const over of [{ targetId: b.user.id }, { targetId: 1 }, { mentions: [a.user.id] }, { positionMs: 0 }, { tag: 'good' }, { atMs: T0 }]) {
    assert.equal((await post(a, { targetType: 'note', text: 'x', ...over }, hd)).status, 422, JSON.stringify(over));
  }
  assert.equal(count('comments'), before);
});

test('note: 本人以外は(組織の管理者でも)読めない。通報・ブロックも無いのと同じ 404。本人は直せて消せる', { skip }, async () => {
  const { a, b, hd, pdId } = await scene();
  const n = await json(await post(b, { targetType: 'note', text: '自分だけ' }, hd), 201);
  assert.equal((await patch(a, n.id, { text: 'x' }, hd)).status, 404); // a は管理者
  assert.equal((await del(a, n.id, hd)).status, 404);
  assert.equal((await h.call('POST', '/api/reports', a.tok, { targetType: 'comment', targetId: n.id, reason: 'x' }, hd)).status, 404);
  assert.equal((await h.call('POST', '/api/blocks', a.tok, { targetType: 'comment', targetId: n.id }, hd)).status, 404);
  const list = (await json(await h.call('GET', `/api/comments?dayId=${pdId}`, b.tok, undefined, hd))).comments;
  assert.equal(list.some((c) => c.id === n.id), false);
  assert.equal((await candidates(b, 'note', b.user.id, hd)).status, 422);

  const r = await json(await patch(b, n.id, { text: '直した', attributes: ['tactics'], mentions: [] }, hd));
  assert.equal(r.text, '直した'); assert.deepEqual(r.attributes, ['tactics']);
  assert.equal((await patch(b, n.id, { mentions: [a.user.id] }, hd)).status, 422);
  assert.equal((await patch(b, n.id, { tag: 'good' }, hd)).status, 422);
  assert.equal((await del(b, n.id, hd)).status, 204);
});

// ---- 共有リンク ----

const openShare = async (owner, guest, pdId, headers) => {
  const s = await json(await h.call('POST', '/api/shares', owner.tok, { practiceDayId: pdId, permission: 'comment' }, headers), 201);
  return (await json(await h.call('POST', '/api/shares/open', guest.tok, { token: s.token }))).shareId;
};

test('共有: 時刻・属性・レースを保存する。多数決とレースは共有で見える記録だけ。応答の形は変えない', { skip }, async () => {
  // b が作る own の共有: b の記録(上り)だけが見える。a・c の下りは数えない。
  const { b, c, out, org, hd, pdId, ids } = await scene([{ by: 'b', legs: UP }, { legs: DOWN }, { by: 'c', legs: DOWN }]);
  const race = mkRace(org, b, T0, ids[0], 'public');
  mkRace(org, c, T0, ids[2], 'public'); // 共有で見えない艇のレースは数えない
  const shareId = await openShare(b, out, pdId, hd);
  const write = (body) => h.call('POST', `/api/shared-practice/${shareId}/comments`, out.tok, body);
  const r = await json(await write({ targetType: 'day', targetId: pdId, text: 'x', atMs: T0 + 100_000, attributes: ['rig'] }), 201);
  assert.deepEqual(stored(r.id), { at_ms: T0 + 100_000, attributes: '["rig","upwind"]', race_id: race.id });
  assert.deepEqual(Object.keys(r).sort(), ['authorName', 'createdAt', 'id', 'isMine', 'positionMs', 'tag', 'targetId', 'targetType', 'text', 'updatedAt']);
  const video = async (over) => stored((await json(await write({ targetType: 'video', targetId: mkVideo(org, b, over).id, positionMs: 100_000, text: 'x' }), 201)).id);
  assert.deepEqual(await video({}), { at_ms: T0 + 100_000, attributes: '["upwind"]', race_id: race.id });
  assert.deepEqual(await video({ targetSessionId: ids[0] }), { at_ms: T0 + 100_000, attributes: '["upwind"]', race_id: race.id });
  // 共有で見えない艇が撮影対象の動画は、多数決にせず、走りもレースも付けない
  assert.deepEqual(await video({ targetSessionId: ids[1] }), { at_ms: T0 + 100_000, attributes: '[]', race_id: null });
});

test('共有: 開いた人が読めないレースは保存しない', { skip }, async () => {
  const { a, out, org, hd, pdId, ids } = await scene([{ legs: UP }]);
  mkRace(org, a, T0, ids[0]); // 組織限定。開いた人は部員でない
  const shareId = await openShare(a, out, pdId, hd);
  const r = await json(await h.call('POST', `/api/shared-practice/${shareId}/comments`, out.tok, { targetType: 'day', targetId: pdId, text: 'x', atMs: T0 + 100_000 }), 201);
  assert.deepEqual(stored(r.id), { at_ms: T0 + 100_000, attributes: '["upwind"]', race_id: null });
});

test('共有: メンションと note は 422。空の mentions は付けなかったことにする', { skip }, async () => {
  const { a, out, hd, pdId } = await scene();
  const shareId = await openShare(a, out, pdId, hd);
  const write = (body) => h.call('POST', `/api/shared-practice/${shareId}/comments`, out.tok, body);
  const before = count('comments');
  assert.equal((await write({ targetType: 'day', targetId: pdId, text: 'x', mentions: [a.user.id] })).status, 422);
  assert.equal((await write({ targetType: 'day', targetId: pdId, text: 'x', mentions: a.user.id })).status, 422);
  assert.equal((await write({ targetType: 'note', text: 'x' })).status, 422);
  assert.equal((await write({ targetType: 'note', targetId: out.user.id, text: 'x' })).status, 422);
  assert.equal(count('comments'), before);
  await json(await write({ targetType: 'day', targetId: pdId, text: 'x', mentions: [] }), 201);
});

// ---- 消すときの掃除 ----

test('記録・動画を消すと、そのコメントの宛先も消える', { skip }, async () => {
  const { a, b, org, hd, ids } = await scene();
  const v = mkVideo(org, a);
  const s = await json(await post(a, { targetType: 'session', targetId: ids[0], text: 'x', mentions: [b.user.id] }, hd), 201);
  const vc = await json(await post(a, { targetType: 'video', targetId: v.id, positionMs: 0, text: 'x', mentions: [b.user.id] }, hd), 201);
  assert.equal((await h.call('DELETE', `/api/sessions/${ids[0]}`, a.tok, undefined, hd)).status, 204);
  assert.equal((await h.call('DELETE', `/api/videos/${v.id}`, a.tok, undefined, hd)).status, 200);
  assert.deepEqual([mentionRows(s.id), mentionRows(vc.id)], [[], []]);
});

test('退会: 本人のコメント・note と、本人が宛先の行が消える', { skip }, async () => {
  const { a, b, c, hd, pdId } = await scene();
  const { hashPassword } = await import('../server/domain/password.js');
  h.accounts.updateUser(b.user.id, { passwordHash: await hashPassword('password123', { N: 1024, r: 8, p: 1, keyLen: 32, saltLen: 16 }) });
  const mine = await json(await post(b, { targetType: 'day', targetId: pdId, text: 'x', mentions: [a.user.id] }, hd), 201);
  const note = await json(await post(b, { targetType: 'note', text: 'n' }, hd), 201);
  const toMe = await json(await post(a, { targetType: 'day', targetId: pdId, text: 'y', mentions: [b.user.id, c.user.id] }, hd), 201);
  await json(await h.call('DELETE', '/api/me', b.tok, { password: 'password123' }));
  assert.deepEqual(mentionRows(mine.id), []);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM comments WHERE id IN (?, ?)').get(mine.id, note.id).n, 0);
  assert.deepEqual(mentionRows(toMe.id), [c.user.id]);
});

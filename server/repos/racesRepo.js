// server/repos/racesRepo.js
// レース(races・race_entries・race_live_points・race_penalties・race_videos。016、race_rounds・race_round_results・race_entry_past_sessions。019、
// race_ops・race_committee。020)の DB 窓口。
// 入力の検査は domain/race.js、認可は routes/races.js。ここは読み書きだけ(時刻は呼び出し側が渡す)。
// 返す行は camelCase。参加の行は userId を持つが、API の応答には載せない(routes/races.js が項目を選んで返す)。
import { randomBytes } from 'node:crypto';
import { RACE_MAX_MS, CANCELLED_MATCH_MS, escapeLike } from '../domain/race.js';

const genId = (prefix) => `${prefix}_${randomBytes(12).toString('hex')}`;
const LIST_LIMIT = 200; // 一覧の状態ごとの最大件数

const parseLine = (s) => {
  if (!s) return null;
  try { const v = JSON.parse(s); return Array.isArray(v) ? v : null; } catch { return null; }
};
const raceRow = (r) => (r ? {
  id: r.id,
  name: r.name,
  startsAt: Number(r.starts_at),
  endedAt: r.ended_at == null ? null : Number(r.ended_at),
  venue: r.venue ?? null,
  venueLat: r.venue_lat ?? null,
  venueLon: r.venue_lon ?? null,
  className: r.class_name ?? null,
  course: r.course ?? null,
  finishLine: parseLine(r.finish_line),
  discards: Number(r.discards ?? 0),
  visibility: r.visibility,
  orgId: r.org_id ?? null,
  createdByUserId: r.created_by_user_id ?? null,
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
} : null);
const entryRow = (r) => (r ? {
  id: r.id,
  raceId: r.race_id,
  userId: r.user_id,
  sessionId: r.session_id ?? null,
  boatNo: r.boat_no,
  displayName: r.display_name ?? null,
  accountName: r.account_name ?? null,
  finishedMs: r.finished_ms == null ? null : Number(r.finished_ms),
  finishSource: r.finish_source ?? null,
  joinedAt: Number(r.joined_at),
  hasTrack: Number(r.has_track ?? 0) === 1,
} : null);
const roundRow = (r) => (r ? {
  id: r.id,
  raceId: r.race_id,
  startsAt: Number(r.starts_at),
  goalAt: Number(r.goal_at),
  firstFinishAt: r.first_finish_at == null ? null : Number(r.first_finish_at),
  startLine: parseLine(r.start_line),
  finishLine: parseLine(r.finish_line),
  windDeg: r.wind_deg ?? null,
} : null);
const penaltyRow = (r) => ({
  id: r.id,
  raceId: r.race_id,
  entryId: r.entry_id,
  kind: r.kind,
  source: r.source,
  t: r.t == null ? null : Number(r.t),
  lat: r.lat ?? null,
  lon: r.lon ?? null,
});

// 運営の登録(c)が今も有効か。「チーム全員」で入った人は、レースの組織の部員でなくなったら外れた扱いにする(手で足した人は残る)。
const COMMITTEE_ACTIVE = `(c.source = 'manual' OR EXISTS (SELECT 1 FROM org_members m JOIN races cr ON cr.org_id = m.org_id
  WHERE cr.id = c.race_id AND m.user_id = c.user_id))`;
// レース r の運営か(? は userId)。
const IS_COMMITTEE = `EXISTS (SELECT 1 FROM race_committee c WHERE c.race_id = r.id AND c.user_id = ? AND ${COMMITTEE_ACTIVE})`;

// 状態ごとの条件(domain/race.js の raceStatus と同じ規則。now は ? で渡す)。
const STATUS_SQL = {
  upcoming: { where: 'r.starts_at > ?', order: 'r.starts_at ASC, r.id', nows: 1 },
  live: { where: `r.starts_at <= ? AND r.ended_at IS NULL AND r.starts_at + ${RACE_MAX_MS} >= ?`, order: 'r.starts_at DESC, r.id', nows: 2 },
  ended: { where: `r.starts_at <= ? AND (r.ended_at IS NOT NULL OR r.starts_at + ${RACE_MAX_MS} < ?)`, order: 'r.starts_at DESC, r.id', nows: 2 },
};

// その記録を指す参加から、記録・記録から出した結果(自動のフィニッシュ・自動のペナルティ)を外す。
// 記録を消す経路(sessionsRepo.remove・dbRepo.deleteProject)が、同じトランザクションの中で呼ぶ。
// 区切ったレース(019)は、その記録の時間の中の自動のフィニッシュだけ外す(ほかの記録から出した結果は残る)。
export function detachSessionFromRaces(db, sessionId) {
  const span = db.prepare('SELECT started_ms, ended_ms FROM rec_sessions WHERE id = ?').get(sessionId);
  const entries = db.prepare(`SELECT id FROM race_entries WHERE session_id = ?1
    UNION SELECT entry_id FROM race_entry_past_sessions WHERE session_id = ?1`).all(sessionId).map((r) => r.id);
  for (const id of entries) {
    db.prepare(`UPDATE race_round_results SET finished_ms = NULL, finish_source = NULL
      WHERE entry_id = ? AND finish_source = 'auto' AND finished_ms >= ? AND finished_ms <= ?`)
      .run(id, span?.started_ms ?? 0, span?.ended_ms ?? Number.MAX_SAFE_INTEGER);
  }
  db.prepare('DELETE FROM race_entry_past_sessions WHERE session_id = ?').run(sessionId);
  const ids = db.prepare('SELECT id FROM race_entries WHERE session_id = ?').all(sessionId).map((r) => r.id);
  for (const id of ids) {
    db.prepare("DELETE FROM race_penalties WHERE entry_id = ? AND source = 'auto'").run(id);
    db.prepare("UPDATE race_entries SET finished_ms = NULL, finish_source = NULL WHERE id = ? AND finish_source = 'auto'").run(id);
  }
  db.prepare('UPDATE race_entries SET session_id = NULL WHERE session_id = ?').run(sessionId);
}

export function createRacesRepo({ db }) {
  const tx = (fn) => {
    db.exec('BEGIN');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };

  // 参加の行(アカウント名・航跡があるか付き)。
  const ENTRY_SELECT = `SELECT e.*, u.name AS account_name,
      (EXISTS (SELECT 1 FROM rec_sessions rs JOIN tracks t ON t.session_id = rs.id WHERE rs.id = e.session_id AND rs.status = 'finalized')
       OR EXISTS (SELECT 1 FROM race_entry_past_sessions ps JOIN rec_sessions rs ON rs.id = ps.session_id JOIN tracks t ON t.session_id = rs.id
         WHERE ps.entry_id = e.id AND rs.status = 'finalized')
       OR EXISTS (SELECT 1 FROM race_live_points p WHERE p.entry_id = e.id)) AS has_track
    FROM race_entries e LEFT JOIN users u ON u.id = e.user_id`;

  const roundsOf = (raceId) => db.prepare('SELECT * FROM race_rounds WHERE race_id = ? ORDER BY starts_at, id').all(raceId).map(roundRow);
  // そのレースの記号を codes の内容にする(codes に無い艇の記号は消す。手入力のフィニッシュは残る)。
  const setRoundCodes = (roundId, codes) => {
    db.prepare('UPDATE race_round_results SET code = NULL WHERE round_id = ?').run(roundId);
    for (const [entryId, code] of Object.entries(codes)) {
      db.prepare('INSERT OR IGNORE INTO race_round_results (round_id, entry_id) VALUES (?, ?)').run(roundId, entryId);
      db.prepare('UPDATE race_round_results SET code = ? WHERE round_id = ? AND entry_id = ?').run(code, roundId, entryId);
    }
  };
  const deleteRound = (id) => {
    db.prepare('DELETE FROM race_round_results WHERE round_id = ?').run(id);
    db.prepare('DELETE FROM race_rounds WHERE id = ?').run(id);
  };
  const insertRound = (raceId, r, now) => {
    const id = genId('rr');
    db.prepare(`INSERT INTO race_rounds (id, race_id, starts_at, goal_at, start_line, finish_line, first_finish_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, raceId, r.startsAt, r.goalAt, r.startLine ? JSON.stringify(r.startLine) : null, r.finishLine ? JSON.stringify(r.finishLine) : null, r.firstFinishAt ?? null, now, now);
    if (r.codes) setRoundCodes(id, r.codes);
    return id;
  };

  const getRace = (id) => raceRow(db.prepare('SELECT * FROM races WHERE id = ?').get(id));

  return {
    get: getRace,

    insert({ name, startsAt, venue, venueLat, venueLon, className, finishLine, visibility, orgId, createdByUserId, now }) {
      const id = genId('rc');
      db.prepare(`INSERT INTO races (id, name, starts_at, venue, venue_lat, venue_lon, class_name, finish_line, visibility, org_id, created_by_user_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, name, startsAt, venue, venueLat, venueLon, className, finishLine ? JSON.stringify(finishLine) : null, visibility, orgId, createdByUserId, now, now);
      return getRace(id);
    },

    // 送ったキー(name・startsAt・venue・venueLat・venueLon・className・finishLine・orgId)だけ更新する。無ければ null。
    update(id, patch, now) {
      const cur = getRace(id);
      if (!cur) return null;
      const pick = (k) => (patch[k] !== undefined ? patch[k] : cur[k]);
      const line = pick('finishLine');
      db.prepare(`UPDATE races SET name = ?, starts_at = ?, venue = ?, venue_lat = ?, venue_lon = ?, class_name = ?, finish_line = ?, org_id = ?, updated_at = ?
        WHERE id = ?`)
        .run(pick('name'), pick('startsAt'), pick('venue'), pick('venueLat'), pick('venueLon'), pick('className'), line ? JSON.stringify(line) : null, pick('orgId'), now, id);
      return getRace(id);
    },

    // 終了の時刻を入れる(入っていれば変えない)。無ければ null。
    end(id, now) {
      db.prepare('UPDATE races SET ended_at = ?, updated_at = ? WHERE id = ? AND ended_at IS NULL').run(now, now, id);
      return getRace(id);
    },

    // レースと、参加・位置の点・ペナルティ・共有した動画の紐付けを消す(記録・動画そのものは消さない)。
    // このレースを指すコメント(018)は残し、race_id だけ外す。
    remove(id) {
      return tx(() => {
        db.prepare('UPDATE comments SET race_id = NULL WHERE race_id = ?').run(id);
        const ids = db.prepare('SELECT id FROM race_entries WHERE race_id = ?').all(id).map((r) => r.id);
        for (const e of ids) {
          db.prepare('DELETE FROM race_live_points WHERE entry_id = ?').run(e);
          db.prepare('DELETE FROM race_entry_past_sessions WHERE entry_id = ?').run(e);
        }
        for (const r of roundsOf(id)) deleteRound(r.id);
        db.prepare('DELETE FROM race_penalties WHERE race_id = ?').run(id);
        db.prepare('DELETE FROM race_entries WHERE race_id = ?').run(id);
        db.prepare('DELETE FROM race_videos WHERE race_id = ?').run(id);
        db.prepare('DELETE FROM race_ops WHERE race_id = ?').run(id);
        db.prepare('DELETE FROM race_committee WHERE race_id = ?').run(id);
        return Number(db.prepare('DELETE FROM races WHERE id = ?').run(id).changes) > 0;
      });
    },

    // 一覧。読める範囲(全体公開 + orgIds の組織限定 + 自分が運営のレース)に絞った [{ ...race, entryCount, joined, committee }]。
    // 状態が all・joined のときは live → upcoming → ended の順(各 200 件まで)。live・upcoming は今に近い順、ended は新しい順。
    // joined は userId が参加しているレースだけ。q は名前・場所・クラスの部分一致。
    // excludeCreatorIds(ブロックした人の userId)が作ったレースは出さない(件数の上限の前に外す)。作った人が無い(退会した)レースは出す。
    // ここでの絞り込みは候補を減らすだけ。読めるかの決定は呼び出し側が domain/race.js の canReadRace で行う。
    list({ now, status = 'all', q = '', orgIds = [], userId = null, excludeCreatorIds = [] }) {
      const groups = status === 'live' || status === 'upcoming' || status === 'ended' ? [status] : ['live', 'upcoming', 'ended'];
      const out = [];
      for (const g of groups) {
        const spec = STATUS_SQL[g];
        // ? に入れる値は、文の中に現れる順(SELECT の joined・committee → 状態 → 公開範囲 → joined の絞り込み → q)。
        const args = [userId, userId];
        for (let i = 0; i < spec.nows; i++) args.push(now);
        const where = [spec.where];
        where.push(orgIds.length
          ? `(r.visibility = 'public' OR (r.visibility = 'org' AND r.org_id IN (${orgIds.map(() => '?').join(',')})) OR ${IS_COMMITTEE})`
          : `(r.visibility = 'public' OR ${IS_COMMITTEE})`);
        args.push(...orgIds, userId);
        if (excludeCreatorIds.length) {
          where.push(`(r.created_by_user_id IS NULL OR r.created_by_user_id NOT IN (${excludeCreatorIds.map(() => '?').join(',')}))`);
          args.push(...excludeCreatorIds);
        }
        if (status === 'joined') { where.push('EXISTS (SELECT 1 FROM race_entries j WHERE j.race_id = r.id AND j.user_id = ?)'); args.push(userId); }
        const needle = String(q ?? '').trim();
        if (needle) {
          const like = `%${escapeLike(needle)}%`;
          where.push("(r.name LIKE ? ESCAPE '\\' OR r.venue LIKE ? ESCAPE '\\' OR r.class_name LIKE ? ESCAPE '\\')");
          args.push(like, like, like);
        }
        const rows = db.prepare(`SELECT r.*, (SELECT COUNT(*) FROM race_entries c WHERE c.race_id = r.id) AS entry_count,
            EXISTS (SELECT 1 FROM race_entries m WHERE m.race_id = r.id AND m.user_id = ?) AS joined,
            ${IS_COMMITTEE} AS committee
          FROM races r WHERE ${where.join(' AND ')} ORDER BY ${spec.order} LIMIT ${LIST_LIMIT}`).all(...args);
        for (const r of rows) out.push({ ...raceRow(r), entryCount: Number(r.entry_count), joined: Number(r.joined) === 1, committee: Number(r.committee) === 1 });
      }
      return out;
    },

    // その時刻に開催中で、sessionIds の記録を付けた参加があるレースの ID(コメントのレースの判定。018)。ids は何件でもよい。
    raceIdsAt(sessionIds, atMs) {
      const out = new Set();
      const all = [...new Set(sessionIds)];
      for (let i = 0; i < all.length; i += 500) {
        const part = all.slice(i, i + 500);
        const marks = part.map(() => '?').join(',');
        const rows = db.prepare(`SELECT DISTINCT r.id FROM race_entries e JOIN races r ON r.id = e.race_id
          WHERE (e.session_id IN (${marks}) OR e.id IN (SELECT entry_id FROM race_entry_past_sessions WHERE session_id IN (${marks})))
            AND r.starts_at <= ? AND (r.ended_at IS NULL OR ? <= r.ended_at)`)
          .all(...part, ...part, atMs, atMs);
        for (const r of rows) out.add(r.id);
      }
      return [...out];
    },

    // ---- 運営の状態と登録(020) ----

    // { version, state }(state は JSON の文字列のまま)。無ければ null。
    getOps(raceId) {
      const r = db.prepare('SELECT state, version FROM race_ops WHERE race_id = ?').get(raceId);
      return r ? { version: Number(r.version), state: r.state } : null;
    },
    saveOps(raceId, { version, state }, now) {
      db.prepare(`INSERT INTO race_ops (race_id, state, version, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (race_id) DO UPDATE SET state = excluded.state, version = excluded.version, updated_at = excluded.updated_at`)
        .run(raceId, state, version, now);
    },
    // 運営に登録されているか(作った人は登録に入らない。呼び出し側が別に見る)。
    isCommittee(raceId, userId) {
      if (userId == null) return false;
      return !!db.prepare(`SELECT 1 FROM race_committee c WHERE c.race_id = ? AND c.user_id = ? AND ${COMMITTEE_ACTIVE}`).get(raceId, userId);
    },
    // 今も有効な登録 [{ userId, source }](入れた順)。
    committeeOf(raceId) {
      return db.prepare(`SELECT c.user_id, c.source FROM race_committee c WHERE c.race_id = ? AND ${COMMITTEE_ACTIVE} ORDER BY c.created_at, c.rowid`)
        .all(raceId).map((r) => ({ userId: r.user_id, source: r.source }));
    },
    // 足したら true(もう有効な登録があれば何もしない)。外れた扱いの行は入れ直す。
    addCommittee(raceId, userId, source, now) {
      if (this.isCommittee(raceId, userId)) return false;
      db.prepare('INSERT OR REPLACE INTO race_committee (race_id, user_id, source, created_at) VALUES (?, ?, ?, ?)').run(raceId, userId, source, now);
      return true;
    },
    removeCommittee(raceId, userId) {
      db.prepare('DELETE FROM race_committee WHERE race_id = ? AND user_id = ?').run(raceId, userId);
    },
    // 「チーム全員」で入れた人だけ外す。
    removeTeamCommittee(raceId) {
      db.prepare("DELETE FROM race_committee WHERE race_id = ? AND source = 'team'").run(raceId);
    },

    // ---- 参加 ----

    entriesOf(raceId) {
      return db.prepare(`${ENTRY_SELECT} WHERE e.race_id = ? ORDER BY e.joined_at, e.id`).all(raceId).map(entryRow);
    },
    getEntry(id) {
      return entryRow(db.prepare(`${ENTRY_SELECT} WHERE e.id = ?`).get(id));
    },
    entryOf(raceId, userId) {
      return entryRow(db.prepare(`${ENTRY_SELECT} WHERE e.race_id = ? AND e.user_id = ?`).get(raceId, userId));
    },
    entriesBySession(sessionId) {
      return db.prepare(`${ENTRY_SELECT} WHERE e.session_id = ?1 OR e.id IN (SELECT entry_id FROM race_entry_past_sessions WHERE session_id = ?1)
        ORDER BY e.joined_at, e.id`).all(sessionId).map(entryRow);
    },
    // 参加に付いている記録の ID(前に付けていたもの → いまの記録)。
    sessionIdsOf(entryId) {
      const past = db.prepare(`SELECT ps.session_id AS id FROM race_entry_past_sessions ps LEFT JOIN rec_sessions rs ON rs.id = ps.session_id
        WHERE ps.entry_id = ? ORDER BY rs.started_ms, ps.session_id`).all(entryId).map((r) => r.id);
      const cur = db.prepare('SELECT session_id AS id FROM race_entries WHERE id = ?').get(entryId)?.id;
      return cur ? [...past.filter((id) => id !== cur), cur] : past;
    },

    // 参加する。同じ人・同じレースの再送は艇番・表示名の更新(記録・フィニッシュ・参加の時刻はそのまま)。参加の行を返す。
    upsertEntry({ raceId, userId, boatNo, displayName, now }) {
      return tx(() => {
        const cur = db.prepare('SELECT id FROM race_entries WHERE race_id = ? AND user_id = ?').get(raceId, userId);
        if (cur) {
          db.prepare('UPDATE race_entries SET boat_no = ?, display_name = ? WHERE id = ?').run(boatNo, displayName, cur.id);
          return entryRow(db.prepare(`${ENTRY_SELECT} WHERE e.id = ?`).get(cur.id));
        }
        const id = genId('re');
        db.prepare('INSERT INTO race_entries (id, race_id, user_id, boat_no, display_name, joined_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(id, raceId, userId, boatNo, displayName, now);
        return entryRow(db.prepare(`${ENTRY_SELECT} WHERE e.id = ?`).get(id));
      });
    },

    // 送ったキー(boatNo・displayName)だけ更新する。
    updateEntry(id, patch) {
      const cur = db.prepare('SELECT boat_no, display_name FROM race_entries WHERE id = ?').get(id);
      if (!cur) return null;
      db.prepare('UPDATE race_entries SET boat_no = ?, display_name = ? WHERE id = ?')
        .run(patch.boatNo ?? cur.boat_no, patch.displayName !== undefined ? patch.displayName : cur.display_name, id);
      return this.getEntry(id);
    },

    // 参加を消す(位置の点・ペナルティごと)。
    deleteEntry(id) {
      return tx(() => {
        db.prepare('DELETE FROM race_live_points WHERE entry_id = ?').run(id);
        db.prepare('DELETE FROM race_penalties WHERE entry_id = ?').run(id);
        db.prepare('DELETE FROM race_round_results WHERE entry_id = ?').run(id);
        db.prepare('DELETE FROM race_entry_past_sessions WHERE entry_id = ?').run(id);
        return Number(db.prepare('DELETE FROM race_entries WHERE id = ?').run(id).changes) > 0;
      });
    },

    // 記録を付ける・外す(sessionId が null)。外すときは、その記録から出した結果(自動のフィニッシュ・自動のペナルティ)も消す。
    // 別の記録に替えるとき、いまの記録と時間が重ならなければ、いまの記録も「前に付けていた記録」として残す(1 日の途中での録り直し。019)。
    // keepPast が false なら残さない。外すときは、前に付けていた記録も全部外す。
    setSession(id, sessionId, { keepPast = true } = {}) {
      tx(() => {
        const cur = db.prepare('SELECT session_id FROM race_entries WHERE id = ?').get(id)?.session_id ?? null;
        if (sessionId === null) {
          db.prepare('DELETE FROM race_entry_past_sessions WHERE entry_id = ?').run(id);
          db.prepare("UPDATE race_round_results SET finished_ms = NULL, finish_source = NULL WHERE entry_id = ? AND finish_source = 'auto'").run(id);
        } else {
          db.prepare('DELETE FROM race_entry_past_sessions WHERE entry_id = ? AND session_id = ?').run(id, sessionId);
          const span = (sid) => db.prepare('SELECT started_ms AS a, ended_ms AS b FROM rec_sessions WHERE id = ?').get(sid);
          const p = cur && cur !== sessionId && keepPast ? span(cur) : null;
          const n = span(sessionId);
          if (p && n && (n.a >= (p.b ?? p.a) || (n.b != null && n.b <= p.a))) {
            db.prepare('INSERT OR IGNORE INTO race_entry_past_sessions (entry_id, session_id) VALUES (?, ?)').run(id, cur);
          }
        }
        db.prepare("DELETE FROM race_penalties WHERE entry_id = ? AND source = 'auto'").run(id);
        db.prepare("UPDATE race_entries SET finished_ms = NULL, finish_source = NULL WHERE id = ? AND finish_source = 'auto'").run(id);
        db.prepare('UPDATE race_entries SET session_id = ? WHERE id = ?').run(sessionId, id);
      });
      return this.getEntry(id);
    },

    // 手入力のフィニッシュ(finishedMs が null なら「フィニッシュなし」を手で決める。自動の計算では上書きしない)。
    setManualFinish(id, finishedMs) {
      db.prepare("UPDATE race_entries SET finished_ms = ?, finish_source = 'manual' WHERE id = ?").run(finishedMs, id);
    },

    // ---- 位置の点(レース中) ----

    countLive(entryId) {
      return Number(db.prepare('SELECT COUNT(*) AS n FROM race_live_points WHERE entry_id = ?').get(entryId).n);
    },
    // 点を入れる(同じ時刻の点は無視)。入れた件数。
    insertLive(entryId, points) {
      const ins = db.prepare('INSERT OR IGNORE INTO race_live_points (entry_id, t, lat, lon, speed) VALUES (?, ?, ?, ?, ?)');
      return tx(() => points.reduce((n, p) => n + Number(ins.run(entryId, p.t, p.lat, p.lon, p.speed).changes), 0));
    },
    // from <= t <= to で、since より後の点。[{t,lat,lon,speed}] の時刻順。
    livePoints(entryId, { from, to, since = null }) {
      return db.prepare('SELECT t, lat, lon, speed FROM race_live_points WHERE entry_id = ? AND t >= ? AND t <= ? AND t > ? ORDER BY t')
        .all(entryId, from, to, since ?? -1).map((r) => ({ t: Number(r.t), lat: r.lat, lon: r.lon, speed: r.speed ?? null }));
    },
    clearLive(entryId) {
      db.prepare('DELETE FROM race_live_points WHERE entry_id = ?').run(entryId);
    },

    // ---- 記録から出した結果 ----

    // 確定した記録から出した結果を入れる(1 つのトランザクション)。
    //   位置の点: 消す(確定した航跡が代わりになる)。keepLive なら残す(前に付けていた記録が、まだ確定していないとき)
    //   フィニッシュ: 手入力があれば触らない。無ければ自動の値(null なら無し)
    //   ペナルティ: 取り消していない自動のものを作り直す。取り消し済みの自動と同じ旋回(同じ種類で時刻が 5 秒以内)は作り直さない
    applyAnalysis(entryId, raceId, { finishedMs, turns, now, keepLive = false }) {
      tx(() => {
        if (!keepLive) db.prepare('DELETE FROM race_live_points WHERE entry_id = ?').run(entryId);
        const e = db.prepare('SELECT finish_source FROM race_entries WHERE id = ?').get(entryId);
        if (!e) return;
        if (e.finish_source !== 'manual') {
          db.prepare('UPDATE race_entries SET finished_ms = ?, finish_source = ? WHERE id = ?')
            .run(finishedMs, finishedMs == null ? null : 'auto', entryId);
        }
        const cancelled = db.prepare("SELECT kind, t FROM race_penalties WHERE entry_id = ? AND source = 'auto' AND cancelled_at IS NOT NULL").all(entryId);
        db.prepare("DELETE FROM race_penalties WHERE entry_id = ? AND source = 'auto' AND cancelled_at IS NULL").run(entryId);
        const ins = db.prepare(`INSERT INTO race_penalties (id, race_id, entry_id, kind, source, t, lat, lon, created_at)
          VALUES (?, ?, ?, ?, 'auto', ?, ?, ?, ?)`);
        for (const t of turns) {
          if (cancelled.some((c) => c.kind === t.kind && c.t != null && Math.abs(Number(c.t) - t.t) <= CANCELLED_MATCH_MS)) continue;
          ins.run(genId('rp'), raceId, entryId, t.kind, t.t, t.lat, t.lon, now);
        }
      });
    },

    // ---- 区切ったレース(019) ----

    // 早い順。何レース目かは、この並びの番号。
    roundsOf,

    // 区切りを丸ごと入れ替える。id が今ある区切りと同じものは、手で付けた記号と、新しい時間の中に入る手入力のフィニッシュを残す(自動の時刻は呼び出し側が計算し直す)。
    // 知らない id は新しい区切りとして扱う。
    // 1 着ゴールの時刻(firstFinishAt)は、送られなければ前の値を残す(新しい時間の外になる値は残さない)。codes を送ったレースは、記号をその内容にする。
    replaceRounds(raceId, list, now) {
      tx(() => {
        const old = new Map(roundsOf(raceId).map((r) => [r.id, r]));
        const keep = new Set(list.map((r) => r.id).filter((id) => old.has(id)));
        for (const id of old.keys()) if (!keep.has(id)) deleteRound(id);
        for (const r of list) {
          if (!keep.has(r.id)) { insertRound(raceId, r, now); continue; }
          const prev = old.get(r.id).firstFinishAt;
          const firstFinishAt = r.firstFinishAt !== undefined ? r.firstFinishAt : prev != null && prev > r.startsAt && prev <= r.goalAt ? prev : null;
          db.prepare('UPDATE race_rounds SET starts_at = ?, goal_at = ?, start_line = ?, finish_line = ?, first_finish_at = ?, updated_at = ? WHERE id = ?')
            .run(r.startsAt, r.goalAt, r.startLine ? JSON.stringify(r.startLine) : null, JSON.stringify(r.finishLine), firstFinishAt, now, r.id);
          db.prepare('UPDATE race_round_results SET finished_ms = NULL, finish_source = NULL WHERE round_id = ? AND (finished_ms <= ? OR finished_ms > ?)')
            .run(r.id, r.startsAt, r.goalAt);
          if (r.codes) setRoundCodes(r.id, r.codes);
        }
        db.prepare('UPDATE races SET updated_at = ? WHERE id = ?').run(now, raceId);
      });
      return roundsOf(raceId);
    },

    // 区切る前からある 1 本だけのレース round を、区切りとして保存する。参加ごとのフィニッシュ(手入力かどうかも)を引き継ぐ。
    saveSingleRound(raceId, round, now) {
      return tx(() => {
        const id = insertRound(raceId, round, now);
        db.prepare(`INSERT INTO race_round_results (round_id, entry_id, finished_ms, finish_source)
          SELECT ?, id, finished_ms, finish_source FROM race_entries WHERE race_id = ? AND finished_ms IS NOT NULL`).run(id, raceId);
        return roundRow(db.prepare('SELECT * FROM race_rounds WHERE id = ?').get(id));
      });
    },

    // [{ roundId, entryId, finishedMs, finishSource, code }]
    roundResultsOf(raceId) {
      return db.prepare('SELECT x.* FROM race_round_results x JOIN race_rounds r ON r.id = x.round_id WHERE r.race_id = ?').all(raceId).map((r) => ({
        roundId: r.round_id, entryId: r.entry_id, finishedMs: r.finished_ms == null ? null : Number(r.finished_ms),
        finishSource: r.finish_source ?? null, code: r.code ?? null,
      }));
    },

    // 風向の推定(度。計算できなければ null)。
    setRoundWind(roundId, windDeg) { db.prepare('UPDATE race_rounds SET wind_deg = ? WHERE id = ?').run(windDeg, roundId); },

    // 自動のフィニッシュを入れる(手入力があれば触らない。null なら無し)。
    setAutoRoundFinish(roundId, entryId, finishedMs) {
      db.prepare(`INSERT INTO race_round_results (round_id, entry_id, finished_ms, finish_source) VALUES (?1, ?2, ?3, CASE WHEN ?3 IS NULL THEN NULL ELSE 'auto' END)
        ON CONFLICT (round_id, entry_id) DO UPDATE SET finished_ms = excluded.finished_ms, finish_source = excluded.finish_source
        WHERE race_round_results.finish_source IS NOT 'manual'`).run(roundId, entryId, finishedMs);
    },

    // 手で決める。code(記号。null なら航跡のとおり = 手入力の時刻も消す)か finishedMs(手入力。記号は消える)のどちらか。
    setRoundResult(roundId, entryId, { code, finishedMs }) {
      db.prepare('INSERT OR IGNORE INTO race_round_results (round_id, entry_id) VALUES (?, ?)').run(roundId, entryId);
      const where = 'WHERE round_id = ? AND entry_id = ?';
      if (finishedMs !== undefined) {
        db.prepare(`UPDATE race_round_results SET finished_ms = ?, finish_source = 'manual', code = NULL ${where}`).run(finishedMs, roundId, entryId);
      } else if (code === null) {
        db.prepare(`UPDATE race_round_results SET finished_ms = CASE WHEN finish_source = 'manual' THEN NULL ELSE finished_ms END,
          finish_source = CASE WHEN finish_source = 'manual' THEN NULL ELSE finish_source END, code = NULL ${where}`).run(roundId, entryId);
      } else {
        db.prepare(`UPDATE race_round_results SET code = ? ${where}`).run(code, roundId, entryId);
      }
    },

    setDiscards(raceId, discards, now) {
      db.prepare('UPDATE races SET discards = ?, updated_at = ? WHERE id = ?').run(discards, now, raceId);
      return getRace(raceId);
    },

    // ---- ペナルティ ----

    // 取り消していないペナルティ(時刻順)。entryId を渡すとその艇だけ。
    penaltiesOf(raceId, entryId = null) {
      const rows = entryId
        ? db.prepare('SELECT * FROM race_penalties WHERE race_id = ? AND entry_id = ? AND cancelled_at IS NULL ORDER BY COALESCE(t, created_at), id').all(raceId, entryId)
        : db.prepare('SELECT * FROM race_penalties WHERE race_id = ? AND cancelled_at IS NULL ORDER BY COALESCE(t, created_at), id').all(raceId);
      return rows.map(penaltyRow);
    },
    insertManualPenalty({ raceId, entryId, kind, t, now }) {
      const id = genId('rp');
      db.prepare("INSERT INTO race_penalties (id, race_id, entry_id, kind, source, t, created_at) VALUES (?, ?, ?, ?, 'manual', ?, ?)")
        .run(id, raceId, entryId, kind, t, now);
      return penaltyRow(db.prepare('SELECT * FROM race_penalties WHERE id = ?').get(id));
    },
    // 取り消す(行は残す)。取り消せたら true。無い・別のレース・取り消し済みは false。
    cancelPenalty(raceId, id, now) {
      return Number(db.prepare('UPDATE race_penalties SET cancelled_at = ? WHERE id = ? AND race_id = ? AND cancelled_at IS NULL').run(now, id, raceId).changes) > 0;
    },

    // ---- 共有した動画 ----

    // 共有する(再送は何もしない)。
    shareVideo({ raceId, videoId, userId, now }) {
      db.prepare('INSERT OR IGNORE INTO race_videos (race_id, video_id, shared_by_user_id, shared_at) VALUES (?, ?, ?, ?)').run(raceId, videoId, userId, now);
    },
    // 共有した動画 [{ videoId, sharedByUserId, sharedAt }](共有の早い順)。
    sharedVideos(raceId) {
      return db.prepare('SELECT video_id, shared_by_user_id, shared_at FROM race_videos WHERE race_id = ? ORDER BY shared_at, video_id').all(raceId)
        .map((r) => ({ videoId: r.video_id, sharedByUserId: r.shared_by_user_id, sharedAt: Number(r.shared_at) }));
    },
    // その動画を共有しているレース(通報の対象を読めるかの判定に使う。1 回の問い合わせ)。
    racesOfVideo(videoId) {
      return db.prepare('SELECT r.* FROM race_videos rv JOIN races r ON r.id = rv.race_id WHERE rv.video_id = ?').all(videoId).map(raceRow);
    },
    getSharedVideo(raceId, videoId) {
      const r = db.prepare('SELECT video_id, shared_by_user_id, shared_at FROM race_videos WHERE race_id = ? AND video_id = ?').get(raceId, videoId);
      return r ? { videoId: r.video_id, sharedByUserId: r.shared_by_user_id, sharedAt: Number(r.shared_at) } : null;
    },
    unshareVideo(raceId, videoId) {
      return Number(db.prepare('DELETE FROM race_videos WHERE race_id = ? AND video_id = ?').run(raceId, videoId).changes) > 0;
    },
  };
}

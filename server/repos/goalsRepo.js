// server/repos/goalsRepo.js
// 目標と大会(016)の DB 窓口。個人の大会の予定(user_events)と、組織の目標(orgs.goal・goal_start_date・goal_weeks)。
// 個人の目標の期間(roadmaps.goal_start_date・goal_weeks)は appRepo(自分のロードマップ)にある。
// 入力の検査は domain/goals.js、認可は routes/goals.js。ここは永続化だけ。
import { randomBytes } from 'node:crypto';
import { EVENTS_PER_USER } from '../domain/goals.js';

export function createGoalsRepo({ db }) {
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

  const eventJson = (r) => ({ id: r.id, name: r.name, eventDate: r.event_date, venue: r.venue ?? null, pinned: r.pinned === 1 });
  const getRow = (userId, id) => db.prepare('SELECT * FROM user_events WHERE id = ? AND user_id = ?').get(id, userId);
  // 組織の目標。goal は未設定なら ''(roadmap の GET と同じ)、期間は未設定なら null。組織が無ければ null。
  const getOrgGoal = (orgId) => {
    const r = db.prepare('SELECT goal, goal_start_date, goal_weeks FROM orgs WHERE id = ?').get(orgId);
    if (!r) return null;
    return { goal: r.goal ?? '', startDate: r.goal_start_date ?? null, weeks: r.goal_weeks ?? null };
  };
  const unpinOthers = (userId, exceptId, now) => db.prepare('UPDATE user_events SET pinned = 0, updated_at = ? WHERE user_id = ? AND pinned = 1 AND id != ?')
    .run(now, userId, exceptId);

  return {
    // 自分の大会 1 件。他人の大会・無い大会は null。
    getEvent(userId, id) {
      const r = getRow(userId, id);
      return r ? eventJson(r) : null;
    },

    // eventDate の昇順(同じ日は作った順)。
    listEvents(userId) {
      return db.prepare('SELECT * FROM user_events WHERE user_id = ? ORDER BY event_date, created_at, rowid').all(userId).map(eventJson);
    },

    // 追加。1 人 EVENTS_PER_USER 件まで(超えたら { ok:false, code:'limit' })。pinned:true は同じ人のほかの pinned を外す。
    createEvent({ userId, name, eventDate, venue, pinned, now }) {
      return tx(() => {
        const count = Number(db.prepare('SELECT COUNT(*) AS n FROM user_events WHERE user_id = ?').get(userId).n);
        if (count >= EVENTS_PER_USER) return { ok: false, code: 'limit' };
        const id = `ev_${randomBytes(5).toString('hex')}`;
        if (pinned) unpinOthers(userId, id, now);
        db.prepare('INSERT INTO user_events (id, user_id, name, event_date, venue, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, userId, name, eventDate, venue ?? null, pinned ? 1 : 0, now, now);
        return { ok: true, event: eventJson(getRow(userId, id)) };
      });
    },

    // 送ったキー(name・eventDate・venue・pinned)だけ更新する。他人の大会・無い大会は null。
    updateEvent(userId, id, patch, now) {
      return tx(() => {
        const cur = getRow(userId, id);
        if (!cur) return null;
        const next = {
          name: patch.name ?? cur.name,
          event_date: patch.eventDate ?? cur.event_date,
          venue: patch.venue !== undefined ? patch.venue : cur.venue,
          pinned: patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : cur.pinned,
        };
        if (next.pinned === 1) unpinOthers(userId, id, now);
        db.prepare('UPDATE user_events SET name = ?, event_date = ?, venue = ?, pinned = ?, updated_at = ? WHERE id = ? AND user_id = ?')
          .run(next.name, next.event_date, next.venue, next.pinned, now, id, userId);
        return eventJson(getRow(userId, id));
      });
    },

    // 消せたら true、他人の大会・無い大会は false。
    deleteEvent(userId, id) {
      return Number(db.prepare('DELETE FROM user_events WHERE id = ? AND user_id = ?').run(id, userId).changes) > 0;
    },

    getOrgGoal,

    // goal は必ず書く。startDate・weeks は渡したキーだけ書く(undefined = 今の値を残す、null = 消す)。
    putOrgGoal(orgId, { goal, startDate, weeks }) {
      return tx(() => {
        const cur = db.prepare('SELECT goal_start_date, goal_weeks FROM orgs WHERE id = ?').get(orgId);
        if (!cur) return null;
        db.prepare('UPDATE orgs SET goal = ?, goal_start_date = ?, goal_weeks = ? WHERE id = ?').run(
          goal,
          startDate === undefined ? (cur.goal_start_date ?? null) : startDate,
          weeks === undefined ? (cur.goal_weeks ?? null) : weeks,
          orgId,
        );
        return getOrgGoal(orgId);
      });
    },
  };
}

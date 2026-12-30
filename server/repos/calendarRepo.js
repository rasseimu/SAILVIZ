// server/repos/calendarRepo.js
// ホームのカレンダー(calendar_days)と、練習日ごとの本人の目標(practice_goals)の DB 窓口。022。
// 入力の検査は domain/calendar.js、認可は routes/calendar.js。
// カレンダーは scope = { orgId } か { userId } のどちらか 1 つを指す(両方のキーは渡さない)。
import { randomBytes } from 'node:crypto';
import { CALENDAR_DAYS_MAX } from '../domain/calendar.js';

const dayJson = (r) => ({ id: r.id, kind: r.kind, date: r.date, name: r.name ?? null, venue: r.venue ?? null, note: r.note ?? null });
const where = (scope) => (scope.orgId != null ? ['org_id = ?', scope.orgId] : ['owner_user_id = ?', scope.userId]);

export function createCalendarRepo({ db }) {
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
  const get = (scope, id) => {
    const [w, key] = where(scope);
    const r = db.prepare(`SELECT * FROM calendar_days WHERE id = ? AND ${w}`).get(id, key);
    return r ? dayJson(r) : null;
  };
  const practiceOn = (scope, date) => {
    const [w, key] = where(scope);
    return db.prepare(`SELECT id FROM calendar_days WHERE ${w} AND date = ? AND kind = 'practice'`).get(key, date)?.id ?? null;
  };

  return {
    get,

    // date の昇順(同じ日は作った順)。
    list(scope) {
      const [w, key] = where(scope);
      return db.prepare(`SELECT * FROM calendar_days WHERE ${w} ORDER BY date, created_at, rowid`).all(key).map(dayJson);
    },

    // dates の日数ぶん入れて、入れた(直した)行を返す。上限を超えるなら 1 件も入れず null。
    // もう練習が入っている日は重ねず、note が送られたときだけ連絡事項を置きかえる(空で消さない)。
    add(scope, { kind, dates, name, venue, note, byUserId, now }) {
      return tx(() => {
        const [w, key] = where(scope);
        const count = Number(db.prepare(`SELECT COUNT(*) AS n FROM calendar_days WHERE ${w}`).get(key).n);
        const found = dates.map((date) => (kind === 'practice' ? practiceOn(scope, date) : null));
        if (count + found.filter((id) => id == null).length > CALENDAR_DAYS_MAX) return null;
        return dates.map((date, i) => {
          let id = found[i];
          if (id != null) {
            if (note != null) db.prepare('UPDATE calendar_days SET note = ?, updated_at = ? WHERE id = ?').run(note, now, id);
          } else {
            id = `cd_${randomBytes(8).toString('hex')}`;
            db.prepare(`INSERT INTO calendar_days (id, org_id, owner_user_id, kind, date, name, venue, note, created_by_user_id, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
              .run(id, scope.orgId ?? null, scope.orgId != null ? null : scope.userId, kind, date, name, venue, note, byUserId, now, now);
          }
          return get(scope, id);
        });
      });
    },

    // next は calendarNext の値。{ ok:true, day } か { ok:false, code: 'gone' | 'taken' }(移した先の日に、もう練習がある)。
    update(scope, id, next, now) {
      return tx(() => {
        if (!get(scope, id)) return { ok: false, code: 'gone' };
        if (next.kind === 'practice' && ![null, id].includes(practiceOn(scope, next.date))) return { ok: false, code: 'taken' };
        db.prepare('UPDATE calendar_days SET kind = ?, date = ?, name = ?, venue = ?, note = ?, updated_at = ? WHERE id = ?')
          .run(next.kind, next.date, next.name, next.venue, next.note, now, id);
        return { ok: true, day: get(scope, id) };
      });
    },

    // 消せたら true。
    remove(scope, id) {
      const [w, key] = where(scope);
      return Number(db.prepare(`DELETE FROM calendar_days WHERE id = ? AND ${w}`).run(id, key).changes) > 0;
    },

    // 自分の目標すべて。date の昇順。
    listGoals(userId) {
      return db.prepare('SELECT date, text FROM practice_goals WHERE user_id = ? ORDER BY date').all(userId).map((r) => ({ date: r.date, text: r.text }));
    },

    // 1 件 { date, text, orgId }。orgId は見せている組織(023。無ければ null)。目標が無ければ null。
    getGoal(userId, date) {
      const r = db.prepare('SELECT date, text, org_id FROM practice_goals WHERE user_id = ? AND date = ?').get(userId, date);
      return r ? { date: r.date, text: r.text, orgId: r.org_id ?? null } : null;
    },

    // 練習進捗(023)の材料: 組織に見せた目標と、userId が自分だけに書いた目標。[{ userId, date, text, orgId }]。date の降順。
    listGoalsForBoard({ orgId, userId }) {
      return db.prepare('SELECT user_id, date, text, org_id FROM practice_goals WHERE org_id = ? OR (org_id IS NULL AND user_id = ?) ORDER BY date DESC, user_id').all(orgId, userId)
        .map((r) => ({ userId: r.user_id, date: r.date, text: r.text, orgId: r.org_id ?? null }));
    },

    // 空の text は消す(付いたコメントは DB のトリガーが消す)。orgId はこの組織の部員に見せる印。
    // 無ければ本人だけに戻す(「部員に見えます」と出さない古い版のアプリで書いた文を見せない)。
    putGoal(userId, date, text, now, orgId = null) {
      if (text === '') db.prepare('DELETE FROM practice_goals WHERE user_id = ? AND date = ?').run(userId, date);
      else {
        db.prepare(`INSERT INTO practice_goals (user_id, date, text, updated_at, org_id) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (user_id, date) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at, org_id = excluded.org_id`).run(userId, date, text, now, orgId);
      }
      return { date, text };
    },
  };
}

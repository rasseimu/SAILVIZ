// server/repos/sharesRepo.js
// 練習日の共有リンク(practice_shares・practice_share_grants。016)の DB 窓口。認可・入力の検査は呼び出し側(routes/shares.js、domain/comments.js)。
// 返す行は camelCase。token は推測できない乱数(192 bit)で、リンクの URL にだけ使う。
// 退会で消える経路(作った人のリンクと許可・個人の練習日のリンク・本人への許可)は db/eraseUserData.js が持つ。
import { randomBytes } from 'node:crypto';

const genId = () => `sh_${randomBytes(12).toString('hex')}`;
const genToken = () => randomBytes(24).toString('base64url');

const shareRow = (r) => (r ? {
  id: r.id,
  token: r.token,
  practiceDayId: r.practice_day_id,
  createdByUserId: r.created_by_user_id,
  scope: r.scope,
  permission: r.permission,
  revokedAt: r.revoked_at == null ? null : Number(r.revoked_at),
  createdAt: Number(r.created_at),
} : null);

// 練習日の行のうち共有が見る列だけ(点列・web_state は読まない)。
const dayRow = (r) => (r ? { id: r.id, org_id: r.org_id ?? null, owner_user_id: r.owner_user_id ?? null, date: r.date, legacy_name: r.legacy_name ?? null } : null);
const DAY_COLS = 'id, org_id, owner_user_id, date, legacy_name';

export function createSharesRepo({ db }) {
  return {
    get: (id) => shareRow(db.prepare('SELECT * FROM practice_shares WHERE id = ?').get(id)),
    getByToken: (token) => shareRow(db.prepare('SELECT * FROM practice_shares WHERE token = ?').get(token)),

    // 共有が見る練習日の列({ id, org_id, owner_user_id, date, legacy_name })。無ければ null。
    dayOf: (id) => dayRow(db.prepare(`SELECT ${DAY_COLS} FROM practice_days WHERE id = ?`).get(id)),

    // 同じ人・日・権限・scope の、停止していないリンク(いちばん古いもの)。無ければ null。
    findActive({ practiceDayId, createdByUserId, permission, scope }) {
      return shareRow(db.prepare(`SELECT * FROM practice_shares WHERE practice_day_id = ? AND created_by_user_id = ? AND permission = ? AND scope = ?
        AND revoked_at IS NULL ORDER BY created_at, id LIMIT 1`).get(practiceDayId, createdByUserId, permission, scope));
    },

    // 入れた行を返す(id・token は採番)。
    insert({ practiceDayId, createdByUserId, scope, permission, now }) {
      const id = genId();
      db.prepare(`INSERT INTO practice_shares (id, token, practice_day_id, created_by_user_id, scope, permission, revoked_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`).run(id, genToken(), practiceDayId, createdByUserId, scope, permission, now);
      return this.get(id);
    },

    // その人がその日に作った、停止していないリンク(古い順)。
    listActive({ practiceDayId, createdByUserId }) {
      return db.prepare('SELECT * FROM practice_shares WHERE practice_day_id = ? AND created_by_user_id = ? AND revoked_at IS NULL ORDER BY created_at, id')
        .all(practiceDayId, createdByUserId).map(shareRow);
    },

    // 停止する(まだなら停止の時刻を入れる)。既に停止済みなら何も変えない。リンクがあれば true。
    revoke(id, now) {
      db.prepare('UPDATE practice_shares SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, id);
      return !!db.prepare('SELECT 1 FROM practice_shares WHERE id = ?').get(id);
    },

    // リンクを開いた人の許可(再び開いても 1 つ)。
    grant({ shareId, userId, now }) {
      db.prepare('INSERT OR IGNORE INTO practice_share_grants (share_id, user_id, granted_at) VALUES (?, ?, ?)').run(shareId, userId, now);
    },
    hasGrant: (shareId, userId) => !!db.prepare('SELECT 1 FROM practice_share_grants WHERE share_id = ? AND user_id = ?').get(shareId, userId),

    // その人が開いたリンクと、その練習日。開いた新しい順。練習日が無くなったリンクは含めない。
    listGrantedTo(userId) {
      return db.prepare(`SELECT s.*, g.granted_at AS granted_at, d.id AS d_id, d.org_id AS d_org_id, d.owner_user_id AS d_owner_user_id, d.date AS d_date, d.legacy_name AS d_legacy_name
        FROM practice_share_grants g JOIN practice_shares s ON s.id = g.share_id JOIN practice_days d ON d.id = s.practice_day_id
        WHERE g.user_id = ? ORDER BY g.granted_at DESC, s.id`).all(userId).map((r) => ({
        share: shareRow(r),
        grantedAt: Number(r.granted_at),
        day: dayRow({ id: r.d_id, org_id: r.d_org_id, owner_user_id: r.d_owner_user_id, date: r.d_date, legacy_name: r.d_legacy_name }),
      }));
    },
  };
}

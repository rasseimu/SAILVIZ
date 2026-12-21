// server/repos/commentsRepo.js
// コメント(comments。016)と通報(reports。016)の DB 窓口。認可・入力の検査は呼び出し側(routes/comments.js・reports.js、domain/comments.js)。
// 返すコメントは { id, orgId, targetType, targetId, positionMs, tag, text, authorUserId, createdAt, updatedAt }。
// 記録・動画を消すときのコメントの削除は、消す側(sessionsRepo・videosRepo・dbRepo)が同じトランザクションの中でする。
import { randomBytes } from 'node:crypto';

const genId = (prefix) => `${prefix}_${randomBytes(12).toString('hex')}`;
const CHUNK = 500; // IN (...) に並べる ID の数(SQLite の変数の上限に余裕を持たせる)

const rowOf = (r) => (r ? {
  id: r.id,
  orgId: r.org_id ?? null,
  targetType: r.target_type,
  targetId: r.target_id,
  positionMs: r.position_ms == null ? null : Number(r.position_ms),
  tag: r.tag ?? null,
  text: r.text,
  authorUserId: r.author_user_id,
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
} : null);

const TYPES = ['day', 'session', 'video'];

export function createCommentsRepo({ db }) {
  // 種類ごとの対象 ID(targets = { day: [...], session: [...], video: [...] })を、CHUNK 件ずつの問い合わせにして各行を fn に渡す。
  const eachChunk = (targets, sqlFor, fn) => {
    for (const type of TYPES) {
      const ids = [...new Set(targets?.[type] ?? [])];
      for (let i = 0; i < ids.length; i += CHUNK) {
        const part = ids.slice(i, i + CHUNK);
        fn(type, db.prepare(sqlFor(part.length)).all(type, ...part));
      }
    }
  };
  const marks = (n) => Array.from({ length: n }, () => '?').join(',');

  return {
    get(id) {
      return rowOf(db.prepare('SELECT * FROM comments WHERE id = ?').get(id));
    },

    // 入れた行を返す。id は省略すると採番する(テストでは固定できる)。
    insert({ id = genId('cm'), orgId = null, targetType, targetId, positionMs = null, tag = null, text, authorUserId, now }) {
      db.prepare(`INSERT INTO comments (id, org_id, target_type, target_id, position_ms, tag, text, author_user_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, orgId, targetType, targetId, positionMs, tag, text, authorUserId, now, now);
      return this.get(id);
    },

    // patch = { text?, tag? }(送ったキーだけ。tag は null で消す)。更新後の行。無ければ null。
    update(id, patch, now) {
      const cur = db.prepare('SELECT * FROM comments WHERE id = ?').get(id);
      if (!cur) return null;
      db.prepare('UPDATE comments SET text = ?, tag = ?, updated_at = ? WHERE id = ?')
        .run(patch.text ?? cur.text, patch.tag !== undefined ? patch.tag : cur.tag, now, id);
      return this.get(id);
    },

    // 消せたら true。
    remove(id) {
      return Number(db.prepare('DELETE FROM comments WHERE id = ?').run(id).changes) > 0;
    },

    // 対象 { day: [ID...], session: [...], video: [...] } へのコメント全部を、createdAt → id の昇順で。
    listByTargets(targets) {
      const out = [];
      eachChunk(targets, (n) => `SELECT * FROM comments WHERE target_type = ? AND target_id IN (${marks(n)})`,
        (_, rows) => { for (const r of rows) out.push(rowOf(r)); });
      return out.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },

    // 対象ごとの件数。Map('day:<ID>' → 件数)。コメントの数によらず、対象の種類ごと(CHUNK 件ずつ)の問い合わせだけで数える。
    countByTargets(targets) {
      const out = new Map();
      eachChunk(targets, (n) => `SELECT target_id, COUNT(*) AS n FROM comments WHERE target_type = ? AND target_id IN (${marks(n)}) GROUP BY target_id`,
        (type, rows) => { for (const r of rows) out.set(`${type}:${r.target_id}`, Number(r.n)); });
      return out;
    },

    // ---- 通報 ----

    // 同じ人が同じ対象を通報したことがあるか(通知のメールを重ねて送らないために見る)。
    hasReport({ reporterUserId, targetType, targetId }) {
      return !!db.prepare('SELECT 1 FROM reports WHERE reporter_user_id = ? AND target_type = ? AND target_id = ? LIMIT 1')
        .get(reporterUserId, targetType, targetId);
    },

    // 通報を入れて ID を返す。
    insertReport({ targetType, targetId, reporterUserId, reason, now }) {
      const id = genId('rp');
      db.prepare('INSERT INTO reports (id, target_type, target_id, reporter_user_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, targetType, targetId, reporterUserId, reason, now);
      return id;
    },
  };
}

// server/repos/commentsRepo.js
// コメント(comments。016・018)と宛先(comment_mentions。018)、通報(reports。016)の DB 窓口。
// 認可・入力の検査は呼び出し側(routes/comments.js・reports.js、domain/comments.js)。
// 返すコメントは { id, orgId, targetType, targetId, positionMs, tag, text, authorUserId, createdAt, updatedAt,
//   atMs, attributes: [属性], raceId, mentions: [userId(付けた順)], practiceDate(022。note だけ) }。
// 記録・動画を消すときのコメントの削除は、消す側(sessionsRepo・videosRepo・dbRepo)が同じトランザクションの中でする。
// 宛先は、どこからコメントを消しても DB のトリガー(018)が消す。
import { randomBytes } from 'node:crypto';

const genId = (prefix) => `${prefix}_${randomBytes(12).toString('hex')}`;
const CHUNK = 500; // IN (...) に並べる ID の数(SQLite の変数の上限に余裕を持たせる)

const parseAttributes = (s) => {
  try { const v = JSON.parse(s); return Array.isArray(v) ? v : []; } catch { return []; }
};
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
  atMs: r.at_ms == null ? null : Number(r.at_ms),
  attributes: parseAttributes(r.attributes),
  raceId: r.race_id ?? null,
  practiceDate: r.practice_date ?? null,
} : null);

const TYPES = ['day', 'session', 'video']; // 練習日の一覧・件数に出る対象(note は出さない)
const marks = (n) => Array.from({ length: n }, () => '?').join(',');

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

  // 行 → コメント。宛先はまとめて引く(1 件ずつ引かない)。
  const commentsOf = (rows) => {
    const out = rows.map((r) => ({ ...rowOf(r), mentions: [] }));
    const byId = new Map(out.map((c) => [c.id, c]));
    const ids = [...byId.keys()];
    for (let i = 0; i < ids.length; i += CHUNK) {
      const part = ids.slice(i, i + CHUNK);
      for (const m of db.prepare(`SELECT comment_id, user_id FROM comment_mentions WHERE comment_id IN (${marks(part.length)}) ORDER BY rowid`).all(...part)) {
        byId.get(m.comment_id).mentions.push(m.user_id);
      }
    }
    return out;
  };

  // 入れ子可の小さなトランザクション(videosRepo と同じ。既に BEGIN 済みなら SAVEPOINT)。
  const tx = (fn) => {
    const nested = db.isTransaction === true;
    db.exec(nested ? 'SAVEPOINT cm_tx' : 'BEGIN');
    try {
      const out = fn();
      db.exec(nested ? 'RELEASE cm_tx' : 'COMMIT');
      return out;
    } catch (e) {
      try { if (nested) db.exec('ROLLBACK TO cm_tx; RELEASE cm_tx'); else if (db.isTransaction) db.exec('ROLLBACK'); } catch { /* 元の例外を優先 */ }
      throw e;
    }
  };

  const setMentions = (commentId, userIds) => {
    db.prepare('DELETE FROM comment_mentions WHERE comment_id = ?').run(commentId);
    const ins = db.prepare('INSERT OR IGNORE INTO comment_mentions (comment_id, user_id) VALUES (?, ?)');
    for (const uid of userIds) ins.run(commentId, uid);
  };

  return {
    get(id) {
      const r = db.prepare('SELECT * FROM comments WHERE id = ?').get(id);
      return r ? commentsOf([r])[0] : null;
    },

    // 入れた行を返す。id は省略すると採番する(テストでは固定できる)。
    insert({ id = genId('cm'), orgId = null, targetType, targetId, positionMs = null, tag = null, text, authorUserId, now, atMs = null, attributes = [], raceId = null, mentions = [], practiceDate = null }) {
      tx(() => {
        db.prepare(`INSERT INTO comments (id, org_id, target_type, target_id, position_ms, tag, text, author_user_id, created_at, updated_at, at_ms, attributes, race_id, practice_date)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, orgId, targetType, targetId, positionMs, tag, text, authorUserId, now, now, atMs, JSON.stringify(attributes), raceId, practiceDate);
        setMentions(id, mentions);
      });
      return this.get(id);
    },

    // patch = { text?, tag?, attributes?, mentions? }(送ったキーだけ。tag は null、attributes・mentions は空の配列で消す)。更新後の行。無ければ null。
    update(id, patch, now) {
      const found = tx(() => {
        const cur = db.prepare('SELECT * FROM comments WHERE id = ?').get(id);
        if (!cur) return false;
        db.prepare('UPDATE comments SET text = ?, tag = ?, attributes = ?, updated_at = ? WHERE id = ?')
          .run(patch.text ?? cur.text, patch.tag !== undefined ? patch.tag : cur.tag,
            patch.attributes !== undefined ? JSON.stringify(patch.attributes) : cur.attributes, now, id);
        if (patch.mentions !== undefined) setMentions(id, patch.mentions);
        return true;
      });
      return found ? this.get(id) : null;
    },

    // 消せたら true。
    remove(id) {
      return Number(db.prepare('DELETE FROM comments WHERE id = ?').run(id).changes) > 0;
    },

    // 対象 { day: [ID...], session: [...], video: [...] } へのコメント全部を、createdAt → id の昇順で。
    listByTargets(targets) {
      const out = [];
      eachChunk(targets, (n) => `SELECT * FROM comments WHERE target_type = ? AND target_id IN (${marks(n)})`,
        (_, rows) => { out.push(...rows); });
      return commentsOf(out).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },

    // 対象ごとの件数。Map('day:<ID>' → 件数)。コメントの数によらず、対象の種類ごと(CHUNK 件ずつ)の問い合わせだけで数える。
    countByTargets(targets) {
      const out = new Map();
      eachChunk(targets, (n) => `SELECT target_id, COUNT(*) AS n FROM comments WHERE target_type = ? AND target_id IN (${marks(n)}) GROUP BY target_id`,
        (type, rows) => { for (const r of rows) out.set(`${type}:${r.target_id}`, Number(r.n)); });
      return out;
    },

    // 反省の一覧の候補を新しい順(createdAt → id の降順)で limit 件: userId がメンションされたものと、userId が書いた宛先の無いもの(note を含む)。
    // attribute は保存値で絞る。before = { createdAt, id } より後ろ(古い側)だけ。読めるかの判定は呼び出し側。
    listFeed({ userId, attribute = null, before = null, limit }) {
      const where = ["c.target_type NOT IN ('goal', 'comment')", `(EXISTS (SELECT 1 FROM comment_mentions m WHERE m.comment_id = c.id AND m.user_id = ?)
        OR (c.author_user_id = ? AND NOT EXISTS (SELECT 1 FROM comment_mentions m WHERE m.comment_id = c.id)))`];
      const args = [userId, userId];
      if (attribute != null) {
        where.push('EXISTS (SELECT 1 FROM json_each(c.attributes) a WHERE a.value = ?)');
        args.push(attribute);
      }
      if (before) {
        where.push('(c.created_at < ? OR (c.created_at = ? AND c.id < ?))');
        args.push(before.createdAt, before.createdAt, before.id);
      }
      return commentsOf(db.prepare(`SELECT c.* FROM comments c WHERE ${where.join(' AND ')} ORDER BY c.created_at DESC, c.id DESC LIMIT ?`)
        .all(...args, limit));
    },

    // 練習進捗(023)の材料: 組織のコメント全部(返信・目標へのコメントも)と、userId が自分だけに書いた note。createdAt → id の昇順。
    listForBoard({ orgId, userId }) {
      return commentsOf(db.prepare(`SELECT * FROM comments WHERE org_id = ?1
        UNION ALL SELECT * FROM comments WHERE org_id IS NULL AND target_type = 'note' AND author_user_id = ?2
        ORDER BY created_at, id`).all(orgId, userId));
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

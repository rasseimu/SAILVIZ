// server/repos/blocksRepo.js
// ユーザーのブロック(user_blocks。017)の DB 窓口。認可・入力の検査は呼び出し側(routes/blocks.js、domain/blocks.js)。
// ブロックは blocker → blocked の向きだけ(blocked 側の応答は変えない)。同じ組は 1 行で、もう一度ブロックしても何も足さない。
// id はブロックごとの不透明な ID(blocked の userId を含めない)。
// 隠す側は blockedBy(blockerId) を 1 リクエストにつき 1 回だけ引いて、各ルートの一覧・詳細・再生で使う(api.js の getBlocked)。
import { randomBytes } from 'node:crypto';

const genId = () => `bl_${randomBytes(12).toString('hex')}`;

export function createBlocksRepo({ db }) {
  return {
    // ブロックを足す。{ id, created }: 新しい行なら created = true、同じ組が既にあれば何も変えずその id と created = false。
    add(blockerId, blockedId, now) {
      if (blockerId === blockedId) throw new Error('自分自身はブロックできません');
      const cur = db.prepare('SELECT id FROM user_blocks WHERE blocker_user_id = ? AND blocked_user_id = ?').get(blockerId, blockedId);
      if (cur) return { id: cur.id, created: false };
      const id = genId();
      db.prepare('INSERT INTO user_blocks (id, blocker_user_id, blocked_user_id, created_at) VALUES (?, ?, ?, ?)').run(id, blockerId, blockedId, now);
      return { id, created: true };
    },

    // その人のブロック [{ id, blockedUserId, createdAt }](新しい順。同じ時刻は後に足したものが先)。
    list(blockerId) {
      return db.prepare('SELECT id, blocked_user_id, created_at FROM user_blocks WHERE blocker_user_id = ? ORDER BY created_at DESC, rowid DESC').all(blockerId)
        .map((r) => ({ id: r.id, blockedUserId: r.blocked_user_id, createdAt: Number(r.created_at) }));
    },

    // その人自身のブロックだけ消す。消せたら true(ほかの人のもの・無い id は false)。
    remove(blockerId, id) {
      return Number(db.prepare('DELETE FROM user_blocks WHERE id = ? AND blocker_user_id = ?').run(id, blockerId).changes) > 0;
    },

    // その人がブロックした相手の userId の Set(無ければ空)。
    blockedBy(blockerId) {
      if (blockerId == null) return new Set();
      return new Set(db.prepare('SELECT blocked_user_id FROM user_blocks WHERE blocker_user_id = ?').all(blockerId).map((r) => r.blocked_user_id));
    },

    // 退会: その人がブロックした行とされた行を消す(db/eraseUserData.js と同じ。単独で呼ぶ用)。
    eraseUser(userId) {
      db.prepare('DELETE FROM user_blocks WHERE blocker_user_id = ? OR blocked_user_id = ?').run(userId, userId);
    },
  };
}

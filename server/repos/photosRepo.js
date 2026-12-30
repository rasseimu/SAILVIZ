// server/repos/photosRepo.js
// 練習の写真(photos。024)の DB 窓口。認可・R2 の操作は呼び出し側。返す行は camelCase。
const rowOf = (r) => (r ? {
  id: r.id, orgId: r.org_id, practiceDate: r.practice_date, uploaderUserId: r.uploader_user_id, originalName: r.original_name,
  takenAt: Number(r.taken_at), width: Number(r.width), height: Number(r.height), sizeBytes: Number(r.size_bytes), thumbBytes: Number(r.thumb_bytes),
  r2Key: r.r2_key, thumbKey: r.thumb_key, status: r.status, createdAt: Number(r.created_at),
} : null);
const purgeRow = (r) => ({ photoId: r.photo_id, r2Key: r.r2_key, thumbKey: r.thumb_key });

export function createPhotosRepo({ db }) {
  const q = {
    get: db.prepare('SELECT * FROM photos WHERE id = ?'),
    dup: db.prepare('SELECT * FROM photos WHERE org_id = ? AND uploader_user_id = ? AND original_name = ? AND taken_at = ?'),
    byDay: db.prepare("SELECT * FROM photos WHERE org_id = ? AND practice_date = ? AND status = 'ready' ORDER BY taken_at, id"),
    byUploader: db.prepare('SELECT * FROM photos WHERE uploader_user_id = ?'),
    stale: db.prepare("SELECT * FROM photos WHERE status = 'uploading' AND created_at <= ?"),
    insert: db.prepare(`INSERT INTO photos (id, org_id, practice_date, uploader_user_id, original_name, taken_at, width, height,
      size_bytes, thumb_bytes, r2_key, thumb_key, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    restart: db.prepare(`UPDATE photos SET width = ?, height = ?, size_bytes = ?, thumb_bytes = ?, created_at = ? WHERE id = ? AND status = 'uploading'`),
    ready: db.prepare("UPDATE photos SET status = 'ready' WHERE id = ? AND status = 'uploading'"),
    del: db.prepare('DELETE FROM photos WHERE id = ?'),
    detach: db.prepare("UPDATE photos SET uploader_user_id = 'deleted-' || id WHERE id = ?"),
    purgeAdd: db.prepare('INSERT OR REPLACE INTO photo_purges (photo_id, r2_key, thumb_key, created_at) VALUES (?, ?, ?, ?)'),
    purges: db.prepare('SELECT * FROM photo_purges ORDER BY created_at, photo_id'),
    purgeDel: db.prepare('DELETE FROM photo_purges WHERE photo_id = ?'),
  };
  // 入れ子可の小さなトランザクション(videosRepo と同じ)。
  const tx = (fn) => {
    const nested = db.isTransaction === true;
    db.exec(nested ? 'SAVEPOINT photo_tx' : 'BEGIN');
    try {
      const out = fn();
      db.exec(nested ? 'RELEASE photo_tx' : 'COMMIT');
      return out;
    } catch (e) {
      try { if (nested) db.exec('ROLLBACK TO photo_tx; RELEASE photo_tx'); else if (db.isTransaction) db.exec('ROLLBACK'); } catch { /* 元の例外を優先 */ }
      throw e;
    }
  };
  const purgeAndDelete = (p, nowMs) => {
    q.purgeAdd.run(p.id, p.r2Key, p.thumbKey, nowMs);
    q.del.run(p.id);
  };

  return {
    get: (id) => rowOf(q.get.get(id)),
    findDup: ({ orgId, uploaderUserId, originalName, takenAt }) => rowOf(q.dup.get(orgId, uploaderUserId, originalName, takenAt)),
    create(p) {
      q.insert.run(p.id, p.orgId, p.practiceDate, p.uploaderUserId, p.originalName, p.takenAt, p.width, p.height,
        p.sizeBytes, p.thumbBytes, p.r2Key, p.thumbKey, p.status ?? 'uploading', p.createdAt);
      return this.get(p.id);
    },
    // 送り直し(大きさを申告し直す)。uploading でなければ false。
    restart: (id, { width, height, sizeBytes, thumbBytes, nowMs }) => Number(q.restart.run(width, height, sizeBytes, thumbBytes, nowMs, id).changes) > 0,
    markReady: (id) => Number(q.ready.run(id).changes) > 0,
    // 見せてよい(ready)写真だけ。撮った時刻の昇順。
    listByDay: (orgId, date) => q.byDay.all(orgId, date).map(rowOf),
    // 行を消して削除待ちへ。無ければ false。
    deleteWithPurge: (id, nowMs) => tx(() => {
      const p = rowOf(q.get.get(id));
      if (!p) return false;
      purgeAndDelete(p, nowMs);
      return true;
    }),
    // 送りかけのまま staleMs 以上たった写真を削除待ちへ。
    expireUploads: (nowMs, staleMs) => tx(() => { for (const r of q.stale.all(nowMs - staleMs)) purgeAndDelete(rowOf(r), nowMs); }),
    // 退会: 送りかけは削除、送り終えた写真は組織の記録として残して投稿者を外す(動画の releaseUploader と同じ)。
    // トランザクションは張らない(呼び出し側 deleteMe の中で呼ぶ)。
    releaseUploader(userId, nowMs) {
      for (const r of q.byUploader.all(userId)) {
        if (r.status === 'uploading') purgeAndDelete(rowOf(r), nowMs); else q.detach.run(r.id);
      }
    },
    listPurges: () => q.purges.all().map(purgeRow),
    removePurge: (id) => { q.purgeDel.run(id); },
  };
}

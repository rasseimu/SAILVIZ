// server/repos/videosRepo.js
// 練習動画(videos。010)の DB 窓口。認可・R2/Drive の操作は呼び出し側。ここは読み書きだけ。
// 返す行は camelCase。alsoInShot は配列。
const rowOf = (r) => (r ? {
  id: r.id,
  orgId: r.org_id,
  practiceDate: r.practice_date,
  uploaderUserId: r.uploader_user_id,
  originalName: r.original_name,
  recordedAt: Number(r.recorded_at),
  durationS: Number(r.duration_s),
  sizeBytes: Number(r.size_bytes),
  offsetMs: Number(r.offset_ms),
  storage: r.storage,
  r2Key: r.r2_key ?? null,
  r2UploadId: r.r2_upload_id ?? null,
  driveFileId: r.drive_file_id ?? null,
  status: r.status,
  visibility: r.visibility,
  filmedFromSessionId: r.filmed_from_session_id ?? null,
  targetSessionId: r.target_session_id ?? null,
  targetConfidence: r.target_confidence,
  targetSource: r.target_source,
  alsoInShot: JSON.parse(r.also_in_shot || '[]'),
  createdAt: r.created_at == null ? null : Number(r.created_at),
  archivedAt: r.archived_at == null ? null : Number(r.archived_at),
  r2DeletedAt: r.r2_deleted_at == null ? null : Number(r.r2_deleted_at),
  archivingStartedAt: r.archiving_started_at == null ? null : Number(r.archiving_started_at),
  driveBackup: r.drive_backup ?? null,
  driveBackupAt: r.drive_backup_at == null ? null : Number(r.drive_backup_at),
} : null);

const purgeRow = (r) => (r ? {
  videoId: r.video_id, archiveAttempted: Number(r.archive_attempted) === 1, r2Key: r.r2_key ?? null, r2UploadId: r.r2_upload_id ?? null, driveFileId: r.drive_file_id ?? null,
  wasArchiving: Number(r.was_archiving) === 1, createdAt: Number(r.created_at),
} : null);

// setStatus の extra で更新してよい列(キー → 列名)。
const EXTRA_COLS = {
  r2UploadId: 'r2_upload_id', driveFileId: 'drive_file_id', storage: 'storage',
  archivedAt: 'archived_at', r2DeletedAt: 'r2_deleted_at', sizeBytes: 'size_bytes', archivingStartedAt: 'archiving_started_at', archiveAttempted: 'archive_attempted',
};

export function createVideosRepo({ db }) {
  const q = {
    get: db.prepare('SELECT * FROM videos WHERE id = ?'),
    dup: db.prepare('SELECT * FROM videos WHERE org_id = ? AND uploader_user_id = ? AND original_name = ? AND recorded_at = ?'),
    byDay: db.prepare('SELECT * FROM videos WHERE org_id = ? AND practice_date = ? ORDER BY recorded_at, id'),
    archivable: db.prepare(`SELECT * FROM videos WHERE (status = 'ready' AND drive_backup = 'copied' AND created_at <= ?)
      OR (status = 'archiving' AND archiving_started_at IS NOT NULL AND archiving_started_at <= ?) ORDER BY created_at, id`),
    reclaim: db.prepare("UPDATE videos SET archiving_started_at = ? WHERE id = ? AND status = 'archiving' AND archiving_started_at = ?"),
    insert: db.prepare(`INSERT INTO videos
      (id, org_id, practice_date, uploader_user_id, original_name, recorded_at, duration_s, size_bytes, offset_ms, storage,
       r2_key, r2_upload_id, drive_file_id, status, visibility, filmed_from_session_id, target_session_id,
       target_confidence, target_source, also_in_shot, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    setTarget: db.prepare(`UPDATE videos SET target_session_id = ?, target_confidence = ?, also_in_shot = ?,
      target_source = ?, filmed_from_session_id = ? WHERE id = ?`),
    restart: db.prepare("UPDATE videos SET r2_upload_id = ?, size_bytes = ?, duration_s = ?, upload_started_at = COALESCE(?, upload_started_at) WHERE id = ? AND status = 'uploading'"),
    backupPending: db.prepare(`SELECT * FROM videos WHERE org_id = ? AND status = 'ready' AND drive_backup IS NULL
      AND (drive_backup_started_at IS NULL OR drive_backup_started_at <= ?) ORDER BY created_at, id`),
    backupClaim: db.prepare(`UPDATE videos SET drive_backup_started_at = ?, archive_attempted = 1 WHERE id = ? AND status = 'ready'
      AND drive_backup IS NULL AND (drive_backup_started_at IS NULL OR drive_backup_started_at <= ?)`),
    backupFinish: db.prepare(`UPDATE videos SET drive_backup = ?, drive_file_id = ?, drive_backup_at = ?, drive_backup_started_at = NULL
      WHERE id = ? AND drive_backup_started_at = ?`),
    backupRelease: db.prepare('UPDATE videos SET drive_backup_started_at = NULL WHERE id = ? AND drive_backup_started_at = ?'),
    backupClear: db.prepare('UPDATE videos SET drive_backup = NULL, drive_backup_at = NULL, drive_file_id = NULL WHERE id = ?'),
    setOffset: db.prepare('UPDATE videos SET offset_ms = ? WHERE id = ?'),
    purgeInsert: db.prepare(`INSERT INTO video_purges (video_id, r2_key, r2_upload_id, drive_file_id, was_archiving, archive_attempted, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`),
    purgeUpsert: db.prepare(`INSERT INTO video_purges (video_id, r2_key, r2_upload_id, drive_file_id, was_archiving, archive_attempted, created_at)
      VALUES (?, ?, ?, NULL, 0, 0, ?) ON CONFLICT(video_id) DO UPDATE SET r2_key = excluded.r2_key, r2_upload_id = excluded.r2_upload_id`),
    del: db.prepare('DELETE FROM videos WHERE id = ?'),
    byUploader: db.prepare('SELECT * FROM videos WHERE uploader_user_id = ?'),
    detach: db.prepare("UPDATE videos SET uploader_user_id = 'deleted-' || id WHERE id = ?"),
    purges: db.prepare('SELECT * FROM video_purges ORDER BY created_at, video_id'),
    purgeGet: db.prepare('SELECT * FROM video_purges WHERE video_id = ?'),
    purgeDel: db.prepare('DELETE FROM video_purges WHERE video_id = ?'),
  };

  // 動画の行を消して、同じ文の中で削除待ちの行を入れる(呼び出し側がトランザクションの中で呼ぶ)。
  // R2 の実体が消え済み(r2_deleted_at)なら r2_key は載せない。その動画へのコメントと、レースへの共有(race_videos。016)も一緒に消す。
  function purgeAndDelete(r, nowMs) {
    db.prepare("DELETE FROM comments WHERE target_type = 'video' AND target_id = ?").run(r.id);
    db.prepare('DELETE FROM race_videos WHERE video_id = ?').run(r.id);
    q.purgeInsert.run(
      r.id, r.r2_deleted_at == null ? (r.r2_key ?? null) : null, r.status === 'uploading' ? (r.r2_upload_id ?? null) : null,
      r.drive_file_id ?? null, r.status === 'archiving' ? 1 : 0,
      Number(r.archive_attempted) === 1 || r.status === 'archiving' || r.status === 'archived' ? 1 : 0, nowMs,
    );
    q.del.run(r.id);
  }
  // 入れ子可の小さなトランザクション(accountsRepo.withTx と同じ。既に BEGIN 済みなら SAVEPOINT)。
  const tx = (fn) => {
    const nested = db.isTransaction === true;
    db.exec(nested ? 'SAVEPOINT vid_tx' : 'BEGIN');
    try {
      const out = fn();
      db.exec(nested ? 'RELEASE vid_tx' : 'COMMIT');
      return out;
    } catch (e) {
      try { if (nested) db.exec('ROLLBACK TO vid_tx; RELEASE vid_tx'); else if (db.isTransaction) db.exec('ROLLBACK'); } catch { /* 元の例外を優先 */ }
      throw e;
    }
  };

  function update(id, from, to, extra, startedAt) {
    const sets = ['status = ?'];
    const args = [to];
    // archiving を出るときは確保時刻を消す(to が archiving で明示されたときはその値)。
    if (from === 'archiving' && to !== 'archiving') sets.push('archiving_started_at = NULL');
    for (const [k, col] of Object.entries(EXTRA_COLS)) {
      if (extra[k] !== undefined) { sets.push(`${col} = ?`); args.push(extra[k]); }
    }
    const token = startedAt == null ? '' : ' AND archiving_started_at = ?';
    const r = db.prepare(`UPDATE videos SET ${sets.join(', ')} WHERE id = ? AND status = ?${token}`)
      .run(...args, id, from, ...(startedAt == null ? [] : [startedAt]));
    return Number(r.changes) > 0;
  }

  return {
    get: (id) => rowOf(q.get.get(id)),

    create(v) {
      q.insert.run(
        v.id, v.orgId, v.practiceDate, v.uploaderUserId, v.originalName, v.recordedAt, v.durationS, v.sizeBytes, v.offsetMs ?? 0,
        v.storage ?? 'r2', v.r2Key ?? null, v.r2UploadId ?? null, v.driveFileId ?? null, v.status, v.visibility ?? 'org',
        v.filmedFromSessionId ?? null, v.targetSessionId ?? null, v.targetConfidence ?? 'none', v.targetSource ?? 'auto',
        JSON.stringify(v.alsoInShot ?? []), v.createdAt ?? null,
      );
      return this.get(v.id);
    },

    findDup: ({ orgId, uploaderUserId, originalName, recordedAt }) => rowOf(q.dup.get(orgId, uploaderUserId, originalName, recordedAt)),

    // from のときだけ to にする(compare-and-set)。変えられたら true。extra は EXTRA_COLS の列を同時に更新する。
    setStatus(id, from, to, extra = {}) {
      return update(id, from, to, extra, null);
    },

    // archiving を出る遷移。確保時刻が startedAt(この実行が書いた/拾い直した値)のときだけ変える。
    // 別の実行に確保を取られていたら何もせず false。
    leaveArchiving(id, startedAt, to, extra = {}) {
      return update(id, 'archiving', to, extra, startedAt);
    },

    setTarget(id, { targetSessionId, confidence, alsoInShot, source, filmedFromSessionId }) {
      q.setTarget.run(targetSessionId ?? null, confidence, JSON.stringify(alsoInShot ?? []), source, filmedFromSessionId ?? null, id);
      return this.get(id);
    },

    // uploading のまま、アップロードをやり直す(新しい upload id・大きさ・長さを同時に)。uploading でなければ何もせず false。
    restartUpload(id, { r2UploadId, sizeBytes, durationS, nowMs = null }) {
      return Number(q.restart.run(r2UploadId, sizeBytes, durationS, nowMs, id).changes) > 0;
    },

    // 行が無ければ null(消された)。
    setOffset(id, offsetMs) {
      q.setOffset.run(offsetMs, id);
      return this.get(id);
    },

    // 削除: 削除待ち(video_purges)の行と動画の行の削除を 1 トランザクションで。無ければ false。
    deleteWithPurge: (id, nowMs) => tx(() => {
      const r = q.get.get(id);
      if (!r) return false;
      purgeAndDelete(r, nowMs);
      return true;
    }),

    // 退会: その人の uploading/failed は削除(削除待ちへ)、それ以外は残して投稿者を外す('deleted-<動画id>'。UNIQUE があるので動画ごと)。
    // トランザクションは張らない(呼び出し側 deleteMe の中で呼ぶ)。
    releaseUploader(userId, nowMs) {
      for (const r of q.byUploader.all(userId)) {
        if (r.status === 'uploading' || r.status === 'failed') purgeAndDelete(r, nowMs);
        else q.detach.run(r.id);
      }
    },

    // 動画の行が無いまま R2 に実体ができたとき(開始の競合)に、後始末を忘れないよう削除待ちへ入れる。既にあれば upload id を更新。
    addPurge: ({ videoId, r2Key = null, r2UploadId = null, nowMs }) => { q.purgeUpsert.run(videoId, r2Key, r2UploadId, nowMs); },

    // 削除待ちの行(camelCase)。
    listPurges: () => q.purges.all().map(purgeRow),
    getPurge: (id) => purgeRow(q.purgeGet.get(id)),
    removePurge: (id) => { q.purgeDel.run(id); },

    // 録画時刻の昇順。
    listByDay: (orgId, date) => q.byDay.all(orgId, date).map(rowOf),

    // アーカイブ対象: Drive に写し終えた ready で作成から ageMs 以上たった動画、と、archiving のまま staleMs 以上止まった動画(中断の拾い直し)。
    listArchivable: (nowMs, ageMs, staleMs) => q.archivable.all(nowMs - ageMs, nowMs - (staleMs ?? Infinity)).map(rowOf),

    // Drive への自動バックアップがまだの動画(古い順)。写している最中のものは、確保が staleBefore 以前なら含む。
    listBackupPending: (orgId, staleBefore) => q.backupPending.all(orgId, staleBefore).map(rowOf),
    // 写し始めの確保(compare-and-set)。取れたら true。
    claimBackup: (id, token, staleBefore) => Number(q.backupClaim.run(token, id, staleBefore).changes) > 0,
    // 確保(token)を持っているときだけ結果を書く。state は 'copied'(driveFileId は写しの ID)か 'present'(null)。
    finishBackup: (id, token, { state, driveFileId, at }) => Number(q.backupFinish.run(state, driveFileId, at, id, token).changes) > 0,
    releaseBackup: (id, token) => { q.backupRelease.run(id, token); },
    // 写しが Drive から消えていたとき、まだの状態に戻す。
    clearBackup: (id) => { q.backupClear.run(id); },

    // 止まった archiving 行の確保し直し(compare-and-set: 確保時刻が oldStartedAt のときだけ)。取れたら true。
    reclaimArchiving: (id, oldStartedAt, newStartedAt) => Number(q.reclaim.run(newStartedAt, id, oldStartedAt).changes) > 0,
  };
}

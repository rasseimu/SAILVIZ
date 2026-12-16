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
} : null);

// setStatus の extra で更新してよい列(キー → 列名)。
const EXTRA_COLS = {
  r2UploadId: 'r2_upload_id', driveFileId: 'drive_file_id', storage: 'storage',
  archivedAt: 'archived_at', r2DeletedAt: 'r2_deleted_at', sizeBytes: 'size_bytes', archivingStartedAt: 'archiving_started_at',
};

export function createVideosRepo({ db }) {
  const q = {
    get: db.prepare('SELECT * FROM videos WHERE id = ?'),
    dup: db.prepare('SELECT * FROM videos WHERE org_id = ? AND uploader_user_id = ? AND original_name = ? AND recorded_at = ?'),
    byDay: db.prepare('SELECT * FROM videos WHERE org_id = ? AND practice_date = ? ORDER BY recorded_at, id'),
    archivable: db.prepare(`SELECT * FROM videos WHERE (status = 'ready' AND created_at <= ?)
      OR (status = 'archiving' AND archiving_started_at IS NOT NULL AND archiving_started_at <= ?) ORDER BY created_at, id`),
    reclaim: db.prepare("UPDATE videos SET archiving_started_at = ? WHERE id = ? AND status = 'archiving' AND archiving_started_at = ?"),
    insert: db.prepare(`INSERT INTO videos
      (id, org_id, practice_date, uploader_user_id, original_name, recorded_at, duration_s, size_bytes, offset_ms, storage,
       r2_key, r2_upload_id, drive_file_id, status, visibility, filmed_from_session_id, target_session_id,
       target_confidence, target_source, also_in_shot, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    setTarget: db.prepare(`UPDATE videos SET target_session_id = ?, target_confidence = ?, also_in_shot = ?,
      target_source = ?, filmed_from_session_id = ? WHERE id = ?`),
    restart: db.prepare("UPDATE videos SET r2_upload_id = ?, size_bytes = ?, duration_s = ? WHERE id = ? AND status = 'uploading'"),
    setOffset: db.prepare('UPDATE videos SET offset_ms = ? WHERE id = ?'),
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
    restartUpload(id, { r2UploadId, sizeBytes, durationS }) {
      return Number(q.restart.run(r2UploadId, sizeBytes, durationS, id).changes) > 0;
    },

    setOffset(id, offsetMs) {
      q.setOffset.run(offsetMs, id);
      return this.get(id);
    },

    // 録画時刻の昇順。
    listByDay: (orgId, date) => q.byDay.all(orgId, date).map(rowOf),

    // アーカイブ対象: ready で作成から ageMs 以上たった動画、と、archiving のまま staleMs 以上止まった動画(中断の拾い直し)。
    listArchivable: (nowMs, ageMs, staleMs) => q.archivable.all(nowMs - ageMs, nowMs - (staleMs ?? Infinity)).map(rowOf),

    // 止まった archiving 行の確保し直し(compare-and-set: 確保時刻が oldStartedAt のときだけ)。取れたら true。
    reclaimArchiving: (id, oldStartedAt, newStartedAt) => Number(q.reclaim.run(newStartedAt, id, oldStartedAt).changes) > 0,
  };
}

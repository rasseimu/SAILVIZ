// test/db-migrate-session-org.test.js — 015: 練習日の器にある rec_sessions の org_id を器の org_id で埋める。
// node:sqlite が要る(Node >=22.5 / 24)。合成データのみ(ID は org_a / u1 などの記号、名前は合成)。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const [major, minor] = process.versions.node.split('.').map(Number);
const hasSqlite = major > 22 || (major === 22 && minor >= 5);
const skipMsg = hasSqlite ? undefined : 'node:sqlite が要る(Node >=22.5 / 24)';
const MIG_DIR = fileURLToPath(new URL('../server/db/migrations/', import.meta.url));

let openDb, migrate, loadMigrations, createSessionsRepo, sessionTarget, canRead, user;
if (hasSqlite) {
  ({ openDb } = await import('../server/db/connection.js'));
  ({ migrate, loadMigrations } = await import('../server/db/migrate.js'));
  ({ createSessionsRepo } = await import('../server/repos/sessionsRepo.js'));
  ({ sessionTarget } = await import('../server/routes/sessions.js'));
  ({ canRead, user } = await import('../server/domain/policy.js'));
}

const ins = (db, table, r) => {
  const ks = Object.keys(r);
  db.prepare(`INSERT INTO ${table} (${ks.join(', ')}) VALUES (${ks.map(() => '?').join(', ')})`).run(...ks.map((k) => r[k]));
};
const pd = (db, id, over = {}) => ins(db, 'practice_days', { id, date: '2026-10-26', rev: 0, ...over });
const sess = (db, id, over = {}) => ins(db, 'rec_sessions', {
  id, kind: 'practice', status: 'finalized', visibility: 'org', created_at: 1, ...over,
});

// 014 までを当てた DB(015 の前)。
function before015() {
  const db = openDb(':memory:');
  const all = loadMigrations(MIG_DIR);
  assert.ok(all.find((m) => m.version === 15), '015 がある');
  migrate(db, all.filter((m) => m.version < 15), 1);
  return { db, all };
}

test('015 は組織の器の旧セッション・Web で足したセッションに器の org_id を入れ、対象外は変えない', { skip: skipMsg }, () => {
  const { db, all } = before015();
  pd(db, 'pd_org', { org_id: 'org_a', legacy_name: 'sailviz-20261026-0900.sailviz.json' }); // 旧 Web 版から取り込んだ組織の器
  pd(db, 'pd_org2', { org_id: 'org_b' }); // 別組織の器
  pd(db, 'pd_own', { owner_user_id: 'u1' }); // 個人の器
  pd(db, 'pd_none', { legacy_name: 'sailviz-20261027-0900.sailviz.json' }); // 組織なしで取り込んだ器
  ins(db, 'race_records', { id: 'rr1', race_date: '2026-10-26' });

  // org_id が入る行
  sess(db, 's_legacy', { practice_day_id: 'pd_org', position: 0 }); // 旧行(owner NULL)
  sess(db, 's_roster', { practice_day_id: 'pd_org', position: 1, owner_user_id: 'u2', legacy_owner_name: 'テスト太郎' }); // 名簿で結び付いた旧行
  sess(db, 's_web', { practice_day_id: 'pd_org', position: 2, created_by_user_id: 'u3' }); // Web で足した行
  sess(db, 's_web_b', { practice_day_id: 'pd_org2', position: 0, visibility: 'private' }); // 公開範囲では絞らない
  // NULL のまま
  sess(db, 's_own', { practice_day_id: 'pd_own', owner_user_id: 'u1', created_by_user_id: 'u1' }); // 個人の器のアプリ行
  sess(db, 's_none', { practice_day_id: 'pd_none', position: 0 }); // 組織なしで取り込んだ器
  sess(db, 's_race', { kind: 'race', race_record_id: 'rr1', visibility: 'public' }); // レース行
  sess(db, 's_both', { practice_day_id: 'pd_org', race_record_id: 'rr1' }); // レースと練習日の両方を指す
  sess(db, 's_nopd', {}); // 器なし
  sess(db, 's_ghost', { practice_day_id: 'pd_missing' }); // 存在しない器
  // 既に org_id がある行(同値・別値)は不変
  sess(db, 's_same', { practice_day_id: 'pd_org', org_id: 'org_a', owner_user_id: 'u1' });
  sess(db, 's_diff', { practice_day_id: 'pd_org', org_id: 'org_c', owner_user_id: 'u1' });

  const snap = () => Object.fromEntries(db.prepare(
    'SELECT id, owner_user_id, visibility, created_by_user_id, position, kind, legacy_owner_name FROM rec_sessions ORDER BY id',
  ).all().map((r) => [r.id, { ...r }]));
  const beforeRows = snap();

  const upTo015 = all.filter((m) => m.version <= 15); // 016 以降は別のテスト(migration-016.test.js)
  assert.equal(migrate(db, upTo015, 2), 1);
  const org = Object.fromEntries(db.prepare('SELECT id, org_id FROM rec_sessions').all().map((r) => [r.id, r.org_id]));
  assert.deepEqual(org, {
    s_legacy: 'org_a', s_roster: 'org_a', s_web: 'org_a', s_web_b: 'org_b',
    s_own: null, s_none: null, s_race: null, s_both: null, s_nopd: null, s_ghost: null,
    s_same: 'org_a', s_diff: 'org_c',
  });
  assert.deepEqual(snap(), beforeRows, 'owner・visibility・created_by・position などは変えない');
  // 器の org_id は変えない
  assert.deepEqual(db.prepare('SELECT id, org_id FROM practice_days ORDER BY id').all().map((r) => [r.id, r.org_id]),
    [['pd_none', null], ['pd_org', 'org_a'], ['pd_org2', 'org_b'], ['pd_own', null]]);
  // 再実行で 0(適用済み)
  assert.equal(migrate(db, upTo015, 3), 0);
  db.close();
});

test('015 の前は組織メンバーが旧セッションを読めず、後は読める(非メンバーは後も読めない)', { skip: skipMsg }, () => {
  const { db, all } = before015();
  pd(db, 'pd_org', { org_id: 'org_a', legacy_name: 'sailviz-20261026-0900.sailviz.json' });
  sess(db, 's_legacy', { practice_day_id: 'pd_org', position: 0 });
  sess(db, 's_private', { practice_day_id: 'pd_org', position: 1, owner_user_id: 'u2', visibility: 'private' });
  const sessions = createSessionsRepo({ db });
  const member = user('u1', ['org_a'], 'org_a');
  const outsider = user('u9', ['org_b'], 'org_b');
  const target = () => sessionTarget(sessions, sessions.get('s_legacy'));

  assert.equal(canRead(member, target()), false, '015 の前は org_id が NULL で組織メンバーにも見えない(不具合の再現)');
  assert.deepEqual(sessions.listByOrgDate('org_a', '2026-10-26'), []);

  migrate(db, all, 2);
  assert.equal(canRead(member, target()), true);
  assert.equal(canRead(outsider, target()), false);
  // private の旧行は org_id が入っても、所有者でない組織メンバーには見えない。
  assert.equal(sessions.get('s_private').org_id, 'org_a');
  assert.equal(canRead(member, sessionTarget(sessions, sessions.get('s_private'))), false);
  assert.deepEqual(sessions.listByOrgDate('org_a', '2026-10-26').map((s) => s.id), ['s_legacy', 's_private']);
  assert.deepEqual(sessions.listByOrgDate('org_b', '2026-10-26'), []);
  db.close();
});

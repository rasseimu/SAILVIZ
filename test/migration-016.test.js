// test/migration-016.test.js — 016: 立場・組織の目標・ロードマップの週数・大会・コメント・レース・共有・通報の表。
// 後のタスク(コメント・レース・共有)がこの表の形に依存するので、列・型・制約・索引を brief どおりに固定する。
// node:sqlite が要る(Node >=22.5 / 24)。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const [major, minor] = process.versions.node.split('.').map(Number);
const hasSqlite = major > 22 || (major === 22 && minor >= 5);
const skip = hasSqlite ? undefined : 'node:sqlite が要る(Node >=22.5 / 24)';
const MIG_DIR = fileURLToPath(new URL('../server/db/migrations/', import.meta.url));

let openDb, migrate, loadMigrations;
if (hasSqlite) {
  ({ openDb } = await import('../server/db/connection.js'));
  ({ migrate, loadMigrations } = await import('../server/db/migrate.js'));
}

const ins = (db, table, r) => {
  const ks = Object.keys(r);
  db.prepare(`INSERT INTO ${table} (${ks.join(', ')}) VALUES (${ks.map(() => '?').join(', ')})`).run(...ks.map((k) => r[k]));
};
const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
const cols = (db, t) => db.prepare(`PRAGMA table_info(${t})`).all();

// 015 までを当てた DB と、016 を含む全部。
function upTo015() {
  const db = openDb(':memory:');
  const all = loadMigrations(MIG_DIR).filter((m) => m.version <= 16); // 017 以降は別のテスト(migration-017.test.js)
  assert.ok(all.find((m) => m.version === 16), '016 がある');
  migrate(db, all.filter((m) => m.version <= 15), 1);
  return { db, all };
}

// 列の期待: 'id TEXT pk' / 'user_id TEXT nn' / 'pinned INTEGER nn default=0' / 'venue TEXT'(順序もそのまま)
const parseCol = (s) => {
  const [name, type, ...flags] = s.split(' ');
  return {
    name, type, notnull: flags.includes('nn') ? 1 : 0, pk: flags.includes('pk') ? 1 : 0,
    dflt: flags.find((f) => f.startsWith('default='))?.slice(8) ?? null,
  };
};
const shape = (db, t) => cols(db, t).map((c) => ({ name: c.name, type: c.type, notnull: c.notnull, pk: c.pk > 0 ? 1 : 0, dflt: c.dflt_value }));

// pk は複合のとき 1,2 になるので pk 列は 'pk' で指す(順序は PRAGMA の pk の値)。
const NEW_TABLES = {
  user_events: ['id TEXT pk', 'user_id TEXT nn', 'name TEXT nn', 'event_date TEXT nn', 'venue TEXT', 'pinned INTEGER nn default=0', 'created_at INTEGER nn', 'updated_at INTEGER nn'],
  comments: ['id TEXT pk', 'org_id TEXT', 'target_type TEXT nn', 'target_id TEXT nn', 'position_ms INTEGER', 'tag TEXT', 'text TEXT nn', 'author_user_id TEXT nn', 'created_at INTEGER nn', 'updated_at INTEGER nn'],
  races: ['id TEXT pk', 'name TEXT nn', 'starts_at INTEGER nn', 'ended_at INTEGER', 'venue TEXT', 'venue_lat REAL', 'venue_lon REAL', 'class_name TEXT', 'course TEXT', 'finish_line TEXT', 'visibility TEXT nn', 'org_id TEXT', 'created_by_user_id TEXT', 'created_at INTEGER nn', 'updated_at INTEGER nn'],
  race_entries: ['id TEXT pk', 'race_id TEXT nn', 'user_id TEXT nn', 'session_id TEXT', 'boat_no TEXT nn', 'display_name TEXT', 'finished_ms INTEGER', 'finish_source TEXT', 'joined_at INTEGER nn'],
  race_live_points: ['entry_id TEXT nn pk', 't INTEGER nn pk', 'lat REAL nn', 'lon REAL nn', 'speed REAL'],
  race_videos: ['race_id TEXT nn pk', 'video_id TEXT nn pk', 'shared_by_user_id TEXT nn', 'shared_at INTEGER nn'],
  race_penalties: ['id TEXT pk', 'race_id TEXT nn', 'entry_id TEXT nn', 'kind TEXT nn', 'source TEXT nn', 't INTEGER', 'lat REAL', 'lon REAL', 'cancelled_at INTEGER', 'created_at INTEGER nn'],
  practice_shares: ['id TEXT pk', 'token TEXT nn', 'practice_day_id TEXT nn', 'created_by_user_id TEXT nn', 'scope TEXT nn', 'permission TEXT nn', 'revoked_at INTEGER', 'created_at INTEGER nn'],
  practice_share_grants: ['share_id TEXT nn pk', 'user_id TEXT nn pk', 'granted_at INTEGER nn'],
  reports: ['id TEXT pk', 'target_type TEXT nn', 'target_id TEXT nn', 'reporter_user_id TEXT', 'reason TEXT nn', 'created_at INTEGER nn'],
};

test('016 の新しい表は列・型・NOT NULL・主キー・既定値が brief のとおり', { skip }, () => {
  const { db, all } = upTo015();
  const before = tables(db);
  assert.equal(migrate(db, all, 2), 1);
  assert.deepEqual(tables(db).filter((t) => !before.includes(t)).sort(), Object.keys(NEW_TABLES).sort());
  for (const [t, spec] of Object.entries(NEW_TABLES)) {
    // 複合主キーの列は PRAGMA の pk が 1,2。比べるときは 0/1 に畳む。
    assert.deepEqual(shape(db, t), spec.map(parseCol), t);
  }
  db.close();
});

test('016 の既存表への列: users.account_kind・orgs.goal/goal_start_date/goal_weeks・roadmaps.goal_start_date/goal_weeks', { skip }, () => {
  const { db, all } = upTo015();
  const old = { users: cols(db, 'users').map((c) => c.name), orgs: cols(db, 'orgs').map((c) => c.name), roadmaps: cols(db, 'roadmaps').map((c) => c.name) };
  migrate(db, all, 2);
  const added = (t) => cols(db, t).filter((c) => !old[t].includes(c.name)).map((c) => [c.name, c.type, c.notnull, c.dflt_value]);
  assert.deepEqual(added('users'), [['account_kind', 'TEXT', 0, null]]);
  assert.deepEqual(added('orgs'), [['goal', 'TEXT', 0, null], ['goal_start_date', 'TEXT', 0, null], ['goal_weeks', 'INTEGER', 0, null]]);
  assert.deepEqual(added('roadmaps'), [['goal_start_date', 'TEXT', 0, null], ['goal_weeks', 'INTEGER', 0, null]]);
  // 古い列は残り、順序も変わらない(ALTER は末尾に足すだけ)
  for (const t of Object.keys(old)) assert.deepEqual(cols(db, t).map((c) => c.name).slice(0, old[t].length), old[t], t);
  db.close();
});

test('016 の索引と一意制約', { skip }, () => {
  const { db, all } = upTo015();
  migrate(db, all, 2);
  const idx = (t) => db.prepare(`PRAGMA index_list(${t})`).all().filter((i) => i.name.startsWith('idx_'))
    .map((i) => [i.name, i.unique, db.prepare(`PRAGMA index_info(${i.name})`).all().map((c) => c.name).join(',')]).sort();
  assert.deepEqual(idx('user_events'), [['idx_user_events_user', 0, 'user_id,event_date']]);
  assert.deepEqual(idx('comments'), [['idx_comments_target', 0, 'target_type,target_id,created_at']]);
  assert.deepEqual(idx('races'), [['idx_races_starts', 0, 'starts_at']]);
  assert.deepEqual(idx('race_entries'), [['idx_race_entries_session', 0, 'session_id']]);
  assert.deepEqual(idx('race_penalties'), [['idx_race_penalties_race', 0, 'race_id']]);
  // UNIQUE: (race_id, user_id) と token
  const uniq = (t) => db.prepare(`PRAGMA index_list(${t})`).all().filter((i) => i.unique && i.origin === 'u')
    .map((i) => db.prepare(`PRAGMA index_info(${i.name})`).all().map((c) => c.name).join(','));
  assert.deepEqual(uniq('race_entries'), ['race_id,user_id']);
  assert.deepEqual(uniq('practice_shares'), ['token']);
  ins(db, 'race_entries', { id: 'e1', race_id: 'r1', user_id: 'u1', boat_no: '1', joined_at: 1 });
  assert.throws(() => ins(db, 'race_entries', { id: 'e2', race_id: 'r1', user_id: 'u1', boat_no: '2', joined_at: 2 }), /UNIQUE/);
  ins(db, 'race_entries', { id: 'e3', race_id: 'r1', user_id: 'u2', boat_no: '2', joined_at: 2 });
  const share = { practice_day_id: 'pd', created_by_user_id: 'u1', scope: 'own', permission: 'view', created_at: 1 };
  ins(db, 'practice_shares', { id: 's1', token: 't', ...share });
  assert.throws(() => ins(db, 'practice_shares', { id: 's2', token: 't', ...share }), /UNIQUE/);
  // 複合主キー
  ins(db, 'race_live_points', { entry_id: 'e1', t: 1, lat: 35, lon: 139 });
  assert.throws(() => ins(db, 'race_live_points', { entry_id: 'e1', t: 1, lat: 35, lon: 139 }), /UNIQUE|PRIMARY/);
  ins(db, 'race_videos', { race_id: 'r1', video_id: 'v1', shared_by_user_id: 'u1', shared_at: 1 });
  assert.throws(() => ins(db, 'race_videos', { race_id: 'r1', video_id: 'v1', shared_by_user_id: 'u2', shared_at: 2 }), /UNIQUE|PRIMARY/);
  ins(db, 'practice_share_grants', { share_id: 's1', user_id: 'u2', granted_at: 1 });
  assert.throws(() => ins(db, 'practice_share_grants', { share_id: 's1', user_id: 'u2', granted_at: 2 }), /UNIQUE|PRIMARY/);
  db.close();
});

// 良い行と、それを壊す上書き(CHECK 制約で拒否されること)。
const CHECKS = [
  ['comments', { id: 'c', target_type: 'day', target_id: 'd', text: 't', author_user_id: 'u', created_at: 1, updated_at: 1 },
    [{ target_type: 'race' }, { position_ms: -1 }, { tag: 'bad' }], [{ target_type: 'session' }, { target_type: 'video', position_ms: 0, tag: 'good' }, { tag: 'issue' }, { org_id: null }]],
  ['races', { id: 'r', name: 'n', starts_at: 1, visibility: 'org', created_at: 1, updated_at: 1 },
    [{ visibility: 'private' }, { visibility: null }], [{ visibility: 'public' }]],
  ['race_entries', { id: 'e', race_id: 'r', user_id: 'u', boat_no: '1', joined_at: 1 },
    [{ finish_source: 'bad' }], [{ finish_source: 'auto' }, { finish_source: 'manual' }]],
  ['race_penalties', { id: 'p', race_id: 'r', entry_id: 'e', kind: 'turn360', source: 'auto', created_at: 1 },
    [{ kind: 'turn180' }, { source: 'bad' }], [{ kind: 'turn720' }, { kind: 'other', source: 'manual' }]],
  ['practice_shares', { id: 's', token: 't', practice_day_id: 'd', created_by_user_id: 'u', scope: 'own', permission: 'view', created_at: 1 },
    [{ scope: 'all' }, { permission: 'edit' }], [{ scope: 'team', permission: 'comment' }]],
  ['reports', { id: 'x', target_type: 'race', target_id: 't', reason: 'r', created_at: 1 },
    [{ target_type: 'session' }], [{ target_type: 'video' }, { target_type: 'comment', reporter_user_id: null }]],
];
test('016 の CHECK 制約: 許す値だけ通る', { skip }, () => {
  const { db, all } = upTo015();
  migrate(db, all, 2);
  let n = 0;
  for (const [t, good, bad, fine] of CHECKS) {
    // 一意の列(practice_shares.token・race_entries の (race_id, user_id))は行ごとに変える
    const tok = () => ({ ...(good.token ? { token: `t${n}` } : {}), ...(t === 'race_entries' ? { user_id: `u${n}` } : {}) });
    for (const o of bad) assert.throws(() => ins(db, t, { ...good, id: `${good.id}${n += 1}`, ...tok(), ...o }), /CHECK|NOT NULL/, `${t} ${JSON.stringify(o)}`);
    for (const o of [{}, ...fine]) ins(db, t, { ...good, id: `${good.id}${n += 1}`, ...tok(), ...o });
  }
  // users.account_kind
  ins(db, 'users', { id: 'u1', email: 'a@example.test', account_kind: 'player' });
  ins(db, 'users', { id: 'u2', email: 'b@example.test', account_kind: 'coach' });
  ins(db, 'users', { id: 'u3', email: 'c@example.test', account_kind: 'ob' });
  ins(db, 'users', { id: 'u4', email: 'd@example.test' });
  assert.equal(db.prepare('SELECT account_kind FROM users WHERE id = ?').get('u4').account_kind, null);
  assert.throws(() => ins(db, 'users', { id: 'u5', email: 'e@example.test', account_kind: 'admin' }), /CHECK/);
  db.close();
});

test('user_events.pinned の既定は 0・NOT NULL 列は NULL を拒む', { skip }, () => {
  const { db, all } = upTo015();
  migrate(db, all, 2);
  ins(db, 'user_events', { id: 'ev1', user_id: 'u1', name: '全日本', event_date: '2027-08-01', created_at: 1, updated_at: 1 });
  assert.equal(db.prepare('SELECT pinned FROM user_events').get().pinned, 0);
  assert.throws(() => ins(db, 'user_events', { id: 'ev2', user_id: 'u1', name: null, event_date: '2027-08-01', created_at: 1, updated_at: 1 }), /NOT NULL/);
  assert.throws(() => ins(db, 'user_events', { id: 'ev3', user_id: 'u1', name: 'x', event_date: '2027-08-01', pinned: null, created_at: 1, updated_at: 1 }), /NOT NULL/);
  db.close();
});

test('016 は 001〜015 のデータがある DB に当たり、既存の行を一つも変えず、新しい列は NULL のまま', { skip }, () => {
  const { db, all } = upTo015();
  // 既存の各表にデータを入れる(本番に近い: 組織・メンバー・旧データ・アプリの記録・反省・動画)
  ins(db, 'users', { id: 'u1', email: 'a@example.test', name: 'テスト太郎', affiliation_text: 'テスト部', default_visibility: 'org', agreed_at: 1, created_at: 1 });
  ins(db, 'users', { id: 'u2', email: 'b@example.test', name: 'テスト花子', created_at: 2, deleted_at: 9 });
  ins(db, 'orgs', { id: 'o1', name: 'テスト部', created_at: 1 });
  ins(db, 'org_admins', { org_id: 'o1', user_id: 'u1' });
  ins(db, 'org_members', { org_id: 'o1', user_id: 'u1', linked_at: 1 });
  ins(db, 'roadmaps', { id: 'rm_legacy_0', org_id: 'o1', legacy_name: '旧氏名', goal: '旧目標', milestones: '[]', updated_at: 1 });
  ins(db, 'roadmaps', { id: 'rm_0123456789ab', user_id: 'u1', org_id: 'o1', legacy_name: 'テスト太郎', goal: '全日本', milestones: '[{"id":"m1"}]', updated_at: 2 });
  ins(db, 'practice_days', { id: 'pd1', org_id: 'o1', date: '2026-10-26', rev: 3, created_at: 1 });
  ins(db, 'rec_sessions', { id: 's1', practice_day_id: 'pd1', org_id: 'o1', owner_user_id: 'u1', kind: 'practice', status: 'finalized', visibility: 'org', created_at: 1 });
  ins(db, 'reflections', { id: 'pd1_r_aa', practice_day_id: 'pd1', position: 0, author_user_id: 'u1', visibility: 'org', body: '{"id":"refl1"}', created_at: 1, updated_at: 1 });
  ins(db, 'reflection_comments', { id: 'refl1#issue#0', reflection_id: 'refl1', field: 'issue', text: 'c', ts: 1 });
  ins(db, 'erased_keys', { key_hash: 'h', erased_at: 1 });
  assert.ok(tables(db).length >= 20);

  const oldTables = tables(db).filter((t) => t !== 'schema_migrations');
  const oldCols = Object.fromEntries(oldTables.map((t) => [t, cols(db, t).map((c) => c.name)]));
  const snap = () => Object.fromEntries(oldTables.map((t) => [t, db.prepare(`SELECT ${oldCols[t].join(', ')} FROM ${t} ORDER BY rowid`).all().map((r) => ({ ...r }))]));
  const sizes = Object.fromEntries(Object.entries(snap()).map(([t, rows]) => [t, rows.length]));
  for (const t of ['users', 'orgs', 'org_admins', 'org_members', 'roadmaps', 'practice_days', 'rec_sessions', 'reflections', 'reflection_comments', 'erased_keys']) {
    assert.ok(sizes[t] > 0, `${t} にデータがある`);
  }
  const beforeRows = snap();

  assert.equal(migrate(db, all, 2), 1);
  assert.deepEqual(snap(), beforeRows, '既存の表の既存の列は 1 行も変わらない');
  assert.deepEqual(db.prepare('SELECT account_kind FROM users').all().map((r) => r.account_kind), [null, null]);
  assert.deepEqual(db.prepare('SELECT goal, goal_start_date, goal_weeks FROM orgs').all().map((r) => ({ ...r })), [{ goal: null, goal_start_date: null, goal_weeks: null }]);
  assert.deepEqual(db.prepare('SELECT goal_start_date, goal_weeks FROM roadmaps').all().map((r) => ({ ...r })), [
    { goal_start_date: null, goal_weeks: null }, { goal_start_date: null, goal_weeks: null }]);
  for (const t of Object.keys(NEW_TABLES)) assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, 0, `${t} は空`);
  // 再実行は何もしない
  assert.equal(migrate(db, all, 3), 0);
  assert.deepEqual(snap(), beforeRows);
  assert.equal(db.prepare('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1').get().version, 16);
  db.close();
});

test('016 が途中で失敗したら全部戻り、記録されない(足した列も残らない)', { skip }, () => {
  const { db, all } = upTo015();
  const m16 = all.find((m) => m.version === 16);
  const broken = { ...m16, sql: `${m16.sql}\nCREATE TABLE user_events (id TEXT);` }; // 同名の表を二重に作って失敗させる
  assert.throws(() => migrate(db, [...all.filter((m) => m.version <= 15), broken], 2), /migration 16 failed/);
  assert.equal(cols(db, 'users').some((c) => c.name === 'account_kind'), false);
  assert.equal(tables(db).includes('user_events'), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 16').get().n, 0);
  // 直したものは当たる
  assert.equal(migrate(db, all, 3), 1);
  db.close();
});

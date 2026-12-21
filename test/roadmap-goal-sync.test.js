// test/roadmap-goal-sync.test.js — roadmaps の新しい 2 列(goal_start_date・goal_weeks。016)が、Web の同期
// (互換 API の PUT /api/overlays/roadmap・db/roadmapSync.js・取込み再実行)で消えず、Web の応答にも出ないこと。
// Web は legacy_name で突き合わせて goal・milestones・extra・updated_at だけ書く。合成データのみ。Node 24 が要る。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApi, skip } from './helpers/apiHarness.js';

let h; let syncRoadmaps; let importFromFiles;
before(async () => {
  if (skip) return;
  h = await startApi();
  ({ syncRoadmaps } = await import('../server/db/roadmapSync.js'));
  ({ importFromFiles } = await import('../server/db/importFromFiles.js'));
});
after(async () => { if (h) await h.close(); });

const PLAN = { goalStartDate: '2027-04-05', goalWeeks: 20 };
const orgH = (o) => ({ 'x-sailviz-org': o.id });
const plan = (userId) => {
  const r = h.db.prepare('SELECT goal_start_date AS s, goal_weeks AS w FROM roadmaps WHERE user_id = ?').get(userId);
  return r ? { goalStartDate: r.s, goalWeeks: r.w } : null;
};
const ms = (over = {}) => ({ id: 'm1', title: '風下マークを速く回る', done: false, doneAt: null, ...over });

// 本人がアプリで期間つきのロードマップを書いた状態を作る。
async function appRoadmap() {
  const u = h.mkUser(); const org = h.mkOrg(u);
  const r = await h.call('PUT', '/api/me/roadmap', u.tok, { goal: 'アプリの目標', milestones: [ms()], ...PLAN }, orgH(org));
  assert.equal(r.status, 200);
  return { u, org };
}

test('Web の PUT /api/overlays/roadmap で目標を書き換えても、期間は残り、アプリの GET に新しい目標と期間が揃って出る', { skip }, async () => {
  const { u, org } = await appRoadmap();
  const web = { [u.user.name]: { goal: 'Web で直した目標', milestones: [ms({ id: 'w1', title: 'Web で足した' })] } };
  assert.equal((await h.call('PUT', '/api/overlays/roadmap', u.tok, web, orgH(org))).status, 200);
  assert.deepEqual(plan(u.user.id), PLAN);
  assert.deepEqual(await (await h.call('GET', '/api/me/roadmap', u.tok, undefined, orgH(org))).json(),
    { goal: 'Web で直した目標', milestones: web[u.user.name].milestones, ...PLAN });
  // Web の応答には新しい 2 列も、その値も出ない(Web の保存形式は変えない)
  const ov = await (await h.call('GET', '/api/overlays/roadmap', u.tok, undefined, orgH(org))).json();
  assert.deepEqual(ov[u.user.name], web[u.user.name]);
  assert.ok(!JSON.stringify(ov).includes('goal_') && !JSON.stringify(ov).includes('goalStart') && !JSON.stringify(ov).includes('2027-04-05'));
  // Web がそのまま書き戻しても(読んだ形のまま)期間は残る
  assert.equal((await h.call('PUT', '/api/overlays/roadmap', u.tok, ov, orgH(org))).status, 200);
  assert.deepEqual(plan(u.user.id), PLAN);
});

test('Web が本人の項目を含まない・空のオーバーレイを書いても、本人の行も期間も消えない', { skip }, async () => {
  const { u, org } = await appRoadmap();
  assert.equal((await h.call('PUT', '/api/overlays/roadmap', u.tok, {}, orgH(org))).status, 200);
  assert.equal((await h.call('PUT', '/api/overlays/roadmap', u.tok, { 別の人: { goal: 'x' } }, orgH(org))).status, 200);
  assert.deepEqual(plan(u.user.id), PLAN);
  assert.equal((await (await h.call('GET', '/api/me/roadmap', u.tok, undefined, orgH(org))).json()).goal, 'アプリの目標');
});

test('repo.writeOverlay(互換の書き込み口)と syncRoadmaps は、既存行の期間を保つ。新しい行の期間は NULL', { skip }, async () => {
  const { u, org } = await appRoadmap();
  const name = u.user.name;
  h.repo.writeOverlay('roadmap', { [name]: { goal: 'g2', milestones: [] }, 新規の人: { goal: 'n' } }, { orgId: org.id, scopeOrgId: org.id });
  assert.deepEqual(plan(u.user.id), PLAN);
  const fresh = h.db.prepare("SELECT goal_start_date AS s, goal_weeks AS w, user_id FROM roadmaps WHERE legacy_name = '新規の人'").get();
  assert.deepEqual({ ...fresh }, { s: null, w: null, user_id: null });
  // syncRoadmaps を直接(同じ名前で内容が違う行・extra つき)
  h.db.exec('BEGIN');
  syncRoadmaps(h.db, [{ id: 'rm_legacy_0', org_id: org.id, legacy_name: name, goal: 'g3', milestones: '[]', extra: '{"k":1}', updated_at: 5 }], { scopeOrgId: org.id });
  h.db.exec('COMMIT');
  assert.deepEqual(plan(u.user.id), PLAN);
  assert.equal(h.db.prepare('SELECT goal FROM roadmaps WHERE user_id = ?').get(u.user.id).goal, 'g3');
  // 入力に無い未付け替えの行は今までどおり消える。本人の行は(期間つきで)残る
  h.db.exec('BEGIN');
  syncRoadmaps(h.db, [], { scopeOrgId: org.id });
  h.db.exec('COMMIT');
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM roadmaps WHERE legacy_name = '新規の人'").get().n, 0);
  assert.deepEqual(plan(u.user.id), PLAN);
});

test('旧データから結び付いた行に、本人がアプリで期間を書いたあと Web が書き換えても、期間は残る', { skip }, async () => {
  const u = h.mkUser(); const org = h.mkOrg(u);
  h.repo.writeOverlay('roadmap', { 旧氏名甲: { goal: '旧目標', milestones: [] } }, { orgId: org.id });
  assert.deepEqual(h.accounts.reattachLegacy({ orgId: org.id, userId: u.user.id, legacyName: '旧氏名甲' }), { reflections: 0, sessions: 0, roadmaps: 1 });
  assert.deepEqual(plan(u.user.id), { goalStartDate: null, goalWeeks: null });
  assert.equal((await h.call('PUT', '/api/me/roadmap', u.tok, { goal: '新目標', milestones: [], ...PLAN }, orgH(org))).status, 200);
  h.repo.writeOverlay('roadmap', { 旧氏名甲: { goal: 'Web の目標', milestones: [ms()] } }, { orgId: org.id, scopeOrgId: org.id });
  assert.deepEqual(plan(u.user.id), PLAN);
  const row = h.db.prepare('SELECT legacy_name, goal FROM roadmaps WHERE user_id = ?').get(u.user.id);
  assert.deepEqual({ ...row }, { legacy_name: '旧氏名甲', goal: 'Web の目標' });
  assert.equal((await (await h.call('GET', '/api/me/roadmap', u.tok, undefined, orgH(org))).json()).goalWeeks, 20);
});

test('取込みの再実行(roadmap.json を入れ直す)も、本人の行の期間を消さない', { skip }, async () => {
  const u = h.mkUser(); const org = h.mkOrg(u);
  const dataDir = await mkdtemp(join(tmpdir(), 'sailviz-goalsync-'));
  await mkdir(join(dataDir, 'projects'), { recursive: true });
  await writeFile(join(dataDir, 'roadmap.json'), JSON.stringify({ 旧氏名乙: { goal: 'g1' }, 別の人乙: { goal: 'b1' } }));
  importFromFiles({ db: h.db, dataDir, orgId: org.id });
  h.accounts.reattachLegacy({ orgId: org.id, userId: u.user.id, legacyName: '旧氏名乙' });
  assert.equal((await h.call('PUT', '/api/me/roadmap', u.tok, { goal: 'アプリ', milestones: [], ...PLAN }, orgH(org))).status, 200);
  await writeFile(join(dataDir, 'roadmap.json'), JSON.stringify({ 旧氏名乙: { goal: 'g2' } }));
  importFromFiles({ db: h.db, dataDir, orgId: org.id, forceReimport: true });
  assert.deepEqual(plan(u.user.id), PLAN);
  assert.equal(h.db.prepare('SELECT goal FROM roadmaps WHERE user_id = ?').get(u.user.id).goal, 'g2');
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM roadmaps WHERE legacy_name = '別の人乙'").get().n, 0); // 未付け替えで入力に無い行は消える(従来どおり)
});

test('互換の読み口(readOverlay。エクスポートもこれを使う)にも新しい 2 列は出ない', { skip }, async () => {
  const { u } = await appRoadmap();
  const all = h.repo.readOverlay('roadmap');
  assert.deepEqual(all[u.user.name], { goal: 'アプリの目標', milestones: [ms()] });
});

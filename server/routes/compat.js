// server/routes/compat.js
// 旧 API(共有ログイン・projects・overlays・sensor-imports・minutes-imports・uploads など)。
// api.js から挙動不変で切り出した。判定順序・バリデーション・戻り値をそのまま保つ。
// 処理したら true、どのパスにも一致しなければ false(呼び出し側が 404 を返す)。
import { send, readBody, ipOf } from './http.js';
import { isAuthorized, sameSecret } from '../auth.js';
import {
  OVERLAY_NAMES, isValidProjectName, isValidProjectId, isValidImportId, isValidUploadFile,
} from '../storage.js';
import { uniqueProjectName } from '../../src/projectfs.js';
import {
  validateCommitRows, mergeRowsByMember, reflectionsFromRows, emptyProject,
} from '../minutesimport.js';
import { practiceSummary } from '../../src/summary.js';
import { parseSensorCsv, jstStamp, buildTrack } from '../sensorimport.js';
import {
  isCompatWriter, canPutDay, canDeleteDay, canSeeProject, filterProject, managedReflectionPredicate, deletableReflectionPredicate, lockedReflectionIds, protectProgress,
  buildReflectionIndex, filterProgressRead, mergeProgressWrite, filterRoadmapRead, mergeRoadmapWrite,
  commentAuthorError, commentableBy,
} from '../domain/compatAccess.js';
import { activeOrgOf } from '../domain/policy.js';
import { rosterForSubject } from '../orgMembers.js';
import { validateVideoAppend, validateVideoTargetPatch } from '../../src/videolink.js';
import { randomBytes } from 'node:crypto';

// 共有ログイン・unlock の失敗の回数制限(IP ごと・別々に数える)。limiter は api.js が createApi ごとに作る。
export const SHARED_LOGIN_LIMIT = { max: 20, windowMs: 15 * 60 * 1000 };
const LOGIN_BODY_MAX = 64 * 1024; // ログインの本文は短い。認証の前なので小さく抑える

export async function compatRoute(req, res, ctx) {
  const {
    legacyMembers = [],
    store, token, viewEnabled, viewSecret, viewUser, viewPassword,
    secureCookie, path, method, requireViewer, requireWrite, accounts, now = Date.now, trash = null, sharedLoginLimiter,
  } = ctx;

  // 秘密の照合と失敗の記録。本文を読み終えたあとに呼ぶ。中で await しないので、同時に送られても上限を超えない。
  // 成功は数えず、成功しても失敗の記録は消さない(1つの IP を部員が共有するので、誰かの成功で消すと制限の意味が薄れる)。
  // 上限なら 429、不一致なら 401 を送って false。
  const checkShared = (kind, matches, message) => {
    const key = `${kind}:${ipOf(req)}`;
    const t = now();
    const { limited, retryAfterMs } = sharedLoginLimiter.check(key, t);
    if (limited) {
      send(res, 429, { error: '試行回数が多すぎます。しばらくしてからやり直してください' },
        { 'retry-after': String(Math.max(1, Math.ceil(retryAfterMs / 1000))) });
      return false;
    }
    if (matches()) return true;
    sharedLoginLimiter.record(key, t);
    send(res, 401, { error: message });
    return false;
  };

  // ---- 認可 ----
  // DB 版の repo(getProjectAccess を持つ)では policy.js の判定で絞る(S2.5-P2)。
  // ファイル版は組織の情報が無いので従来どおり(閲覧ゲート + 書込トークンだけ)。
  const policyOn = typeof store.getProjectAccess === 'function';
  // 所属していない組織をヘッダー(X-Sailviz-Org)で指したユーザーは、旧 API のどの読み書きも 403(設計書 §5.2)。
  const orgForbidden = (s) => {
    if (!s || !s.orgForbidden) return false;
    send(res, 403, { error: 'org_forbidden' });
    return true;
  };
  // 閲覧: 主体を返す。未ログインなら 401 を送って null。ポリシー無効時は true。
  const gateRead = () => {
    if (!policyOn) return requireViewer() ? null : true;
    const s = ctx.getSubject();
    if (orgForbidden(s)) return null;
    if (!s) { send(res, 401, { error: 'login required' }); return null; }
    return s;
  };
  // 書き込み: 主体を返す。未認証(トークンの無い共有ログイン含む)は 401、書けない主体
  // (組織未設定の共有ログイン・表示中の組織が無いユーザー)は 403 を送って null。ポリシー無効時は true。
  const gateWrite = () => {
    if (!policyOn) return requireWrite() ? null : true;
    const s = ctx.getSubject();
    if (orgForbidden(s)) return null;
    if (!s || (s.kind === 'legacy' && !s.canWrite)) { send(res, 401, { error: 'unauthorized' }); return null; }
    if (!isCompatWriter(s)) { send(res, 403, { error: 'forbidden' }); return null; }
    return s;
  };
  // 反省・議事録・進捗のメンバー候補。読み書きの主体と同じ判定(個人アカウントで表示中の組織があればそのメンバー、
  // 共有ログイン・閲覧ゲートの Cookie がある Web・ファイル版(主体 true)は従来の名簿)。
  const rosterOf = (s) => (s === true || !s
    ? rosterForSubject(null, null, null, legacyMembers)
    : rosterForSubject(accounts, s, activeOrgOf(s), legacyMembers));
  // 既存の器の書き込み(無ければ repo が code: 'not_found' を投げる)。
  // ポリシー有効時は見えない・書けない反省には触らない。
  // 作ったアカウント(共有ログインは分からないので null)。
  const creatorOf = (s) => (s?.kind === 'user' ? s.userId : null);
  const putProject = (id, proj, s) => {
    if (!policyOn) return store.writeProject(id, proj);
    const access = store.getProjectAccess(id);
    const orgId = access ? access.orgId : activeOrgOf(s);
    return store.writeProject(id, proj, {
      managedReflection: managedReflectionPredicate(s, orgId),
      deletableReflection: deletableReflectionPredicate(s, orgId),
      createdBy: creatorOf(s),
    });
  };
  // 新しい器を作り { id, name } を返す。ポリシー有効時は表示中の組織の器にする(設計書 §5.5)。
  // ファイル版は同名があれば code: 'exists' を投げる。
  const createNewProject = (name, proj, s) => (policyOn
    ? store.createProject(proj, { name, orgId: activeOrgOf(s), createdBy: creatorOf(s) })
    : store.createProject(proj, { name }));
  // ロードマップは表示中の組織の行だけを読み書きする(設計書 §5.6)。両方に同じ値を渡す
  // (orgId だけ・scopeOrgId だけだと新しい行が範囲の外に入る)。
  const roadmapScope = (s) => ({ orgId: activeOrgOf(s), scopeOrgId: activeOrgOf(s) });

  // 1回の読込みで JSON と access を得る(DB 版)。ファイル版は access なし。
  const loadWithAccess = async (id) => (policyOn
    ? store.readProjectWithAccess(id)
    : { project: await store.readProject(id), access: null });
  // 取込みの書き戻し用: 主体に見える中身だけにした JSON(見えない反省・軌跡は書き戻さない)。
  // 器そのものが見えない(中身がすべて見えない)ときは空の中身にする(PUT は見えない項目に触れない)。
  const loadForWrite = async (id, s) => {
    const { project, access } = await loadWithAccess(id);
    if (!policyOn) return project;
    return filterProject(s, project, access) || { ...project, tracks: [], reflections: [] };
  };

  if (path === '/api/auth') { send(res, 200, { unlocked: isAuthorized(req, token) }); return true; }

  // 閲覧セッションの状態。ゲート無効時は常にログイン済み扱い。
  // 閲覧ゲート Cookie・書込トークン・アカウントのセッション(Cookie sailviz_session / Bearer)を見る。
  // 所属外の X-Sailviz-Org でも 403 にせずログイン済みを返す(ホームに入れる)。
  if (path === '/api/session' && method === 'GET') {
    // 共有ログインのユーザー名は返さない(未ログインでも読める応答なので)。
    // noOrg: 個人アカウントで、どの組織にも所属していない(進捗管理などの組織の画面を出さない目印)。
    const subject = ctx.getSubject();
    send(res, 200, {
      // 主体があればログイン済み(閲覧ゲートの Cookie・書込トークン・アカウント。ゲート無効のファイル版は誰でも)。
      loggedIn: subject != null,
      noOrg: subject?.kind === 'user' && !(subject.orgIds || []).length,
      gate: viewEnabled,
    });
    return true;
  }

  // 閲覧ログイン。user/password を照合し、成功で sailviz_view Cookie を発行。
  if (path === '/api/login' && method === 'POST') {
    if (!viewEnabled) {
      // アカウント機能がある版でゲートが無効なら、共有ログインは無い(成功を装うと Cookie が無いまま 401 になる)。
      if (accounts) send(res, 401, { error: 'メールアドレスとパスワードでログインしてください' });
      else send(res, 200, { loggedIn: true });
      return true;
    }
    const body = await readBody(req, LOGIN_BODY_MAX) || {};
    const rejected = 'ユーザー名またはパスワードが違います';
    // Web はメールアドレスのログインでも先にここを試す。共有ユーザー名がメール形でなければ決して通らないので、
    // 失敗に数えない(個人アカウントのログインで、同じ IP の共有ログインの回数を使い切らないように)。
    if (typeof body.user === 'string' && body.user.includes('@') && !viewUser.includes('@')) {
      send(res, 401, { error: rejected });
      return true;
    }
    const ok = checkShared('login', () => {
      // 片方の不一致で打ち切らず、両方を比べてから判定する(どちらが違うかを応答時間から推測させない)。
      const userOk = sameSecret(body.user, viewUser);
      const passwordOk = sameSecret(body.password, viewPassword);
      return userOk && passwordOk;
    }, rejected);
    if (ok) {
      send(res, 200, { loggedIn: true }, {
        'set-cookie': `sailviz_view=${viewSecret}; HttpOnly; SameSite=Lax; Path=/${secureCookie}`,
      });
    }
    return true;
  }

  if (path === '/api/logout' && method === 'POST') {
    send(res, 200, { loggedIn: false }, {
      'set-cookie': `sailviz_view=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookie}`,
    });
    return true;
  }

  if (path === '/api/sensor-imports' && method === 'POST') {
    const writer = gateWrite(); if (!writer) return true;
    const body = await readBody(req) || {};
    const { person, csv } = body;
    if (typeof csv !== 'string' || typeof person !== 'string') {
      send(res, 400, { error: 'person と csv が必要' }); return true;
    }
    let parsed;
    try { parsed = parseSensorCsv(csv); }
    catch (e) { send(res, 422, { error: String(e.message || e) }); return true; }
    const importId = `imp_${jstStamp(parsed.practiceDate).replace(/-/g, '_')}_${randomBytes(4).toString('hex')}`;
    await store.saveUpload(importId, 'raw.csv', csv);
    // commit できる(PUT できる)器だけを返す。見えても書けない他組織の器は返さない(commit が 404 になるため)。
    // 一致する器が複数あれば、書ける最初の器を返す。
    let matched;
    if (policyOn && typeof store.findReflectionsByDate === 'function') {
      matched = store.findReflectionsByDate(person, parsed.practiceDate)
        .find((c) => canPutDay(writer, store.getProjectAccess(c.id))) || null;
    } else {
      matched = await store.findReflectionByDate(person, parsed.practiceDate);
      if (matched && policyOn && !canPutDay(writer, store.getProjectAccess(matched.id))) matched = null;
    }
    send(res, 200, {
      importId,
      practiceDate: parsed.practiceDate,
      points: parsed.points.length,
      bounds: parsed.bounds,
      matched,
    });
    return true;
  }

  if (path === '/api/minutes-imports/commit' && method === 'POST') {
    const writer = gateWrite(); if (!writer) return true;
    const body = await readBody(req) || {};
    const practiceDate = Number(body.practiceDate);
    const rows = Array.isArray(body.rows) ? body.rows : [];
    const bad = validateCommitRows(rows, practiceDate, rosterOf(writer));
    if (bad) { send(res, 400, { error: bad }); return true; }

    const reflections = reflectionsFromRows({ rows: mergeRowsByMember(rows), now: Date.now() });
    // 日付の合う器をすべて調べ、書ける(自組織の)最初の器を使う。無ければ新しい器を作る。
    let found = null;
    if (policyOn && typeof store.findProjectsByPracticeDate === 'function') {
      found = store.findProjectsByPracticeDate(practiceDate)
        .find((c) => canPutDay(writer, store.getProjectAccess(c.id))) || null;
    } else {
      found = await store.findProjectByPracticeDate(practiceDate);
      if (found && policyOn && !canPutDay(writer, store.getProjectAccess(found.id))) found = null;
    }
    let id, name, created = false, proj;
    if (found) {
      ({ id, name } = found);
      proj = await loadForWrite(id, writer);
      if (!Array.isArray(proj.reflections)) proj.reflections = [];
      proj.reflections.push(...reflections);
      if (typeof proj.practiceDate !== 'number') proj.practiceDate = practiceDate;
      await putProject(id, proj, writer);
    } else {
      // 新しい器(採番は全器の名前と重ならないように。ファイル版はファイル名になる)。
      const existing = (await store.listProjects()).map((p) => p.name);
      proj = emptyProject(practiceDate, new Date().toISOString());
      proj.reflections.push(...reflections);
      ({ id, name } = await createNewProject(uniqueProjectName(practiceDate, existing), proj, writer));
      created = true;
    }
    send(res, 200, { id, name, added: reflections.length, created });
    return true;
  }

  const commitMatch = path.match(/^\/api\/sensor-imports\/([^/]+)\/commit$/);
  if (commitMatch && method === 'POST') {
    const writer = gateWrite(); if (!writer) return true;
    const importId = decodeURIComponent(commitMatch[1]);
    if (!isValidImportId(importId)) { send(res, 400, { error: 'bad importId' }); return true; }
    const body = await readBody(req) || {};
    const { id, boatNumber } = body;
    if (typeof id !== 'string' || !isValidProjectId(id) ||
        typeof boatNumber !== 'string' || !boatNumber.trim()) {
      send(res, 400, { error: 'id と boatNumber が必要' }); return true;
    }
    let csv;
    try { csv = await store.readUpload(importId, 'raw.csv'); }
    catch { send(res, 404, { error: 'import not found' }); return true; }
    let proj, access = null;
    try {
      // 器の読込みは1回だけ(JSON と access を同じ行から得る)。
      const loaded = await loadWithAccess(id);
      access = loaded.access;
      if (policyOn && !canPutDay(writer, access)) throw new Error('forbidden');
      proj = policyOn
        ? filterProject(writer, loaded.project, access) || { ...loaded.project, tracks: [], reflections: [] }
        : loaded.project;
    } catch { send(res, 404, { error: 'project not found' }); return true; }

    const parsed = parseSensorCsv(csv);
    const finalName = `${boatNumber.trim()}_${jstStamp(parsed.points[0].t)}.csv`;
    await store.renameUpload(importId, 'raw.csv', finalName);

    const uploadedAt = Date.now();
    const tracks = Array.isArray(proj.tracks) ? proj.tracks : [];
    const track = buildTrack({
      id: importId,
      name: boatNumber.trim(),
      points: parsed.points,
      bounds: parsed.bounds,
      // 見えない軌跡も数える(色が既存の軌跡と重ならないように)。ポリシー有効時は全軌跡数(access)。
      colorIndex: policyOn ? access.tracks.length : tracks.length,
      source: { importId, filename: finalName, boatNumber: boatNumber.trim(), uploadedAt },
      excludedIntervals: parsed.excludedIntervals,
    });
    tracks.push(track);
    proj.tracks = tracks;
    const logs = Array.isArray(proj.sensorLogs) ? proj.sensorLogs : [];
    logs.push({ id: importId, filename: finalName, size: Buffer.byteLength(csv, 'utf8'), uploadedAt });
    proj.sensorLogs = logs;

    await putProject(id, proj, writer);
    send(res, 200, { id });
    return true;
  }

  const upMatch = path.match(/^\/api\/uploads\/([^/]+)\/([^/]+)$/);
  if (upMatch && method === 'GET') {
    const viewer = gateRead(); if (!viewer) return true;
    // 取込 CSV は組織の情報を持たない。ポリシー有効時は組織設定済みの共有ログインだけ(ユーザーは新 API の
    // GET /api/sessions/:id/csv へ。§10.8)。
    if (policyOn && !(viewer.kind === 'legacy' && viewer.orgId)) { send(res, 403, { error: 'forbidden' }); return true; }
    const importId = decodeURIComponent(upMatch[1]);
    const file = decodeURIComponent(upMatch[2]);
    if (!isValidImportId(importId) || !isValidUploadFile(file)) {
      send(res, 400, { error: 'bad path' }); return true;
    }
    try {
      const text = await store.readUpload(importId, file);
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store' });
      res.end(text);
    } catch { send(res, 404, { error: 'not found' }); }
    return true;
  }

  if (path === '/api/unlock' && method === 'POST') {
    if (!token) { send(res, 503, { error: 'write disabled' }); return true; }
    const body = await readBody(req, LOGIN_BODY_MAX);
    if (checkShared('unlock', () => sameSecret(body?.password, token), 'invalid password')) {
      send(res, 200, { unlocked: true }, {
        'set-cookie': `sailviz_token=${token}; HttpOnly; SameSite=Lax; Path=/${secureCookie}`,
      });
    }
    return true;
  }

  if (path === '/api/lock' && method === 'POST') {
    send(res, 200, { unlocked: false }, {
      'set-cookie': `sailviz_token=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookie}`,
    });
    return true;
  }

  // ポリシー有効時の一覧: 主体に見える器だけ。
  const visibleList = async (subject) => (await store.listProjects())
    .filter(({ id }) => canSeeProject(subject, store.getProjectAccess(id)));

  if (path === '/api/projects' && method === 'GET') {
    const subject = gateRead(); if (!subject) return true;
    send(res, 200, policyOn ? await visibleList(subject) : await store.listProjects()); return true;
  }

  // 新しい器。本文 { name, project } → 201 { id, name }。器の組織は表示中の組織(設計書 §5.5.1)。
  if (path === '/api/projects' && method === 'POST') {
    const writer = gateWrite(); if (!writer) return true;
    const body = await readBody(req) || {};
    const { name, project } = body;
    if (typeof name !== 'string' || !isValidProjectName(name)
        || !project || typeof project !== 'object' || Array.isArray(project)) {
      send(res, 400, { error: 'name と project が必要' }); return true;
    }
    try {
      send(res, 201, await createNewProject(name, project, writer));
    } catch (e) {
      if (e?.code !== 'exists') throw e;
      send(res, 409, { error: 'exists' });
    }
    return true;
  }

  // メンバー候補(画面の @メンション・議事録の取込・進捗の部員一覧)。名簿の1人は src/members.js の形。
  if (path === '/api/members' && method === 'GET') {
    const subject = gateRead(); if (!subject) return true;
    send(res, 200, rosterOf(subject)); return true;
  }

  if (path === '/api/summaries' && method === 'GET') {
    const subject = gateRead(); if (!subject) return true;
    const rows = [];
    for (const { id, name } of await store.listProjects()) {
      try {
        // 器ごとに1回だけ読む。見える中身だけで要約する(見えない器は null)。
        // DB 版は軌跡の点列を読まない(要約に使うのは軌跡の件数と開始時刻だけ)。
        const { project, access } = policyOn ? await store.readSummaryWithAccess(id) : await loadWithAccess(id);
        const proj = policyOn ? filterProject(subject, project, access) : project;
        if (proj) rows.push({ id, name, ...practiceSummary(proj, { name }), ...(policyOn ? { canDelete: canDeleteDay(subject, access) } : {}) });
      } catch { /* 壊れたファイルは飛ばす */ }
    }
    send(res, 200, rows); return true;
  }

  // 練習ごとの反省だけ [{ id, name, reflections }](進捗画面の集計用)。軌跡(点列)を返さないので軽い。
  // 見える反省だけにし、見えない器は出さない(GET /api/projects/:id と同じ判定)。
  if (path === '/api/reflections' && method === 'GET') {
    const subject = gateRead(); if (!subject) return true;
    const rows = [];
    for (const { id, name } of await store.listProjects()) {
      try {
        if (policyOn) {
          const { project, access } = await store.readReflectionsWithAccess(id);
          const proj = filterProject(subject, project, access);
          if (proj) rows.push({ id, name, reflections: proj.reflections, locked: lockedReflectionIds(subject, access) });
        } else {
          const project = await store.readProject(id);
          rows.push({ id, name, reflections: Array.isArray(project.reflections) ? project.reflections : [] });
        }
      } catch { /* 壊れたファイルは飛ばす */ }
    }
    send(res, 200, rows); return true;
  }

  const projMatch = path.match(/^\/api\/projects\/([^/]+)$/);
  if (projMatch) {
    const id = decodeURIComponent(projMatch[1]);
    if (!isValidProjectId(id)) { send(res, 400, { error: 'bad id' }); return true; }
    if (method === 'GET') {
      const subject = gateRead(); if (!subject) return true;
      try {
        const { project, access } = await loadWithAccess(id);
        // 見えない器は存在も伏せて 404。見える器は見える中身だけ返す。
        const proj = policyOn ? filterProject(subject, project, access) : project;
        if (!proj) { send(res, 404, { error: 'not found' }); return true; }
        send(res, 200, policyOn ? { ...proj, _lockedReflections: lockedReflectionIds(subject, access) } : proj);
      } catch { send(res, 404, { error: 'not found' }); }
      return true;
    }
    // PUT は既存の器だけ(新規は POST /api/projects)。無ければ 404、表示中の組織の外の器は 403。
    if (method === 'PUT') {
      const writer = gateWrite(); if (!writer) return true;
      // ファイル版で練習 ID(pd_…)の形はファイル名にならないので、器は無い。
      if (!policyOn && !isValidProjectName(id)) { send(res, 404, { error: 'not found' }); return true; }
      if (policyOn) {
        const access = store.getProjectAccess(id);
        if (!access) { send(res, 404, { error: 'not found' }); return true; }
        if (!canPutDay(writer, access)) { send(res, 403, { error: 'forbidden' }); return true; }
      }
      try {
        await putProject(id, await readBody(req), writer);
      } catch (e) {
        if (e?.code !== 'not_found') throw e;
        send(res, 404, { error: 'not found' }); return true;
      }
      send(res, 200, { ok: true }); return true;
    }
    if (method === 'DELETE') {
      const writer = gateWrite(); if (!writer) return true;
      // 本人が作ったのではない中身が混じる器は消さない(ほかの人・以前のデータを巻き込むため)。
      if (policyOn) {
        const access = store.getProjectAccess(id);
        if (access && !canDeleteDay(writer, access)) { send(res, 403, { error: 'forbidden' }); return true; }
      }
      // 消す前に一時保管(deleted_data_folder。少なくとも1か月残る)へ書き出す。書き出せなければ消さない。
      if (trash && typeof store.exportForTrash === 'function') {
        const exported = await store.exportForTrash(id);
        if (exported) {
          const deletedBy = writer?.kind === 'user' ? { kind: 'user', userId: writer.userId } : { kind: writer?.kind ?? 'token' };
          try {
            await trash.save({ id, name: exported.name, deletedBy, data: exported.data });
          } catch (e) {
            console.error(`[error] 削除した練習の保管に失敗したため削除しません: ${id}: ${e?.message}`);
            send(res, 500, { error: 'backup failed' }); return true;
          }
        }
      }
      try { await store.deleteProject(id); } catch { /* 既に無ければ黙認 */ }
      send(res, 200, { ok: true }); return true;
    }
  }

  // 練習の動画一覧だけの読み・追記(動画フォルダの自動取込。練習全体の PUT で他の編集を上書きしないため)。
  // PATCH 本文 { name, t, target: { sessionId: string|null, source: 'manual' } } → 200 { videos }(その1本の target だけ差し替え。無ければ 404)。
  // GET → { videos }。POST 本文 { videos: [{ id, t, name, durationMs }] } → 200 { videos: 保存後の一覧, added: 足した本数 }。
  // 追記は name + t が未登録のものだけ。権限は練習の GET / PUT と同じ。
  const videosMatch = path.match(/^\/api\/projects\/([^/]+)\/videos$/);
  if (videosMatch && (method === 'GET' || method === 'POST' || method === 'PATCH')) {
    const id = decodeURIComponent(videosMatch[1]);
    if (!isValidProjectId(id)) { send(res, 400, { error: 'bad id' }); return true; }
    if (method === 'GET') {
      const subject = gateRead(); if (!subject) return true;
      // 見えない器は存在も伏せて 404。
      if (policyOn && !canSeeProject(subject, store.getProjectAccess(id))) { send(res, 404, { error: 'not found' }); return true; }
      try {
        send(res, 200, { videos: await store.readVideos(id) });
      } catch { send(res, 404, { error: 'not found' }); }
      return true;
    }
    const writer = gateWrite(); if (!writer) return true;
    if (!policyOn && !isValidProjectName(id)) { send(res, 404, { error: 'not found' }); return true; }
    if (policyOn) {
      const access = store.getProjectAccess(id);
      if (!access) { send(res, 404, { error: 'not found' }); return true; }
      if (!canPutDay(writer, access)) { send(res, 403, { error: 'forbidden' }); return true; }
    }
    const body = await readBody(req);
    if (method === 'PATCH') {
      // 旧(動画フォルダ)の動画1本の target だけを name + t で差し替える。他の項目・他の動画には触れない。
      const bad = validateVideoTargetPatch(body);
      if (bad) { send(res, 400, { error: bad }); return true; }
      try {
        send(res, 200, await store.setVideoTarget(id, { name: body.name, t: body.t }, body.target));
      } catch (e) {
        if (e?.code !== 'not_found') throw e;
        send(res, 404, { error: 'not found' });
      }
      return true;
    }
    const bad = validateVideoAppend(body?.videos);
    if (bad) { send(res, 400, { error: bad }); return true; }
    try {
      send(res, 200, await store.appendVideos(id, body.videos));
    } catch (e) {
      if (e?.code !== 'not_found') throw e;
      send(res, 404, { error: 'not found' });
    }
    return true;
  }

  const ovMatch = path.match(/^\/api\/overlays\/([^/]+)$/);
  if (ovMatch) {
    const name = ovMatch[1];
    if (!OVERLAY_NAMES.includes(name)) { send(res, 400, { error: 'bad overlay' }); return true; }
    if (method === 'GET') {
      const subject = gateRead(); if (!subject) return true;
      if (!policyOn) { send(res, 200, await store.readOverlay(name)); return true; }
      if (name === 'progress') {
        // 読んだ時刻を返す。Web は保存のときに送り返し、それより前からあるコメントを消せる(mergeProgressWrite の readAt)。
        send(res, 200, filterProgressRead(subject, await store.readOverlay(name), buildReflectionIndex(store.listReflectionAccess())),
          { 'x-sailviz-read-at': String(now()), 'x-sailviz-viewer': creatorOf(subject) ?? '-' });
      } else {
        const scope = roadmapScope(subject);
        send(res, 200, filterRoadmapRead(subject, await store.readOverlay(name, scope), store.listRoadmapAccess(scope)));
      }
      return true;
    }
    if (method === 'PUT') {
      const writer = gateWrite(); if (!writer) return true;
      const incoming = await readBody(req);
      // 新しいコメントには名簿の名前が要る(議事録の取込と同じ。ポリシーの有無によらない)。
      // コメントを書けない反省の項目(保存で捨てられる)は問わない。
      const cur = name === 'progress' ? await store.readOverlay(name) : null;
      const readAtHeader = Number(req.headers['x-sailviz-read-at']);
      const readAt = Number.isFinite(readAtHeader) && readAtHeader > 0 ? readAtHeader : undefined;
      const reflIndex = name === 'progress' && policyOn ? buildReflectionIndex(store.listReflectionAccess()) : null;
      if (name === 'progress') {
        const bad = commentAuthorError(cur, incoming, rosterOf(policyOn ? writer : true), {
          readAt, ...(reflIndex ? { canCommentOn: commentableBy(writer, reflIndex) } : {}),
        });
        if (bad) { send(res, 400, { error: bad }); return true; }
      }
      if (!policyOn) { await store.writeOverlay(name, incoming); send(res, 200, { ok: true }); return true; }
      // 全置き換えのうち、見えない・書けない項目は元のまま残す。
      if (name === 'progress') {
        // 進捗は全件を読み、表示中の組織の反省の項目だけを入れ替えて全件を書く(§5.7)。
        await store.writeOverlay(name, protectProgress(writer, cur, mergeProgressWrite(writer, cur, incoming, reflIndex, { readAt }), reflIndex));
      } else {
        // ロードマップは表示中の組織の行だけを読み、その範囲だけを置き換える(他組織の行に触らない)。
        const scope = roadmapScope(writer);
        const cur = await store.readOverlay(name, scope);
        await store.writeOverlay(name, mergeRoadmapWrite(writer, cur, incoming, store.listRoadmapAccess(scope)), scope);
      }
      send(res, 200, { ok: true }); return true;
    }
  }

  return false;
}

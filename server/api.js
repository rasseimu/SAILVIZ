// server/api.js
// http (req,res) を受け /api/* を処理。処理したら true を返す。
// ルートは routes/ のモジュールに分割し、ここは順番に試す小さなディスパッチャに徹する。
// 保存の窓口(repo)・閲覧ゲートの状態・認可ヘルパを ctx にまとめて各ルートへ渡す。
import { send } from './routes/http.js';
import { isAuthorized, isViewer, extractBearer } from './auth.js';
import { createFileRepo } from './repos/fileRepo.js';
import { basemapRoute } from './routes/basemap.js';
import { aiRoute } from './routes/ai.js';
import { compatRoute, SHARED_LOGIN_LIMIT } from './routes/compat.js';
import { createRateLimiter } from './domain/rateLimit.js';
import { createAuthRoute, unavailableRoute } from './routes/auth.js';
import { createOrgsRoute } from './routes/orgs.js';
import { createOrgPracticeRoute } from './routes/orgPractice.js';
import { createDayAnalysisService } from './dayAnalysisService.js';
import { createCommentMomentService } from './commentMomentService.js';
import { createSessionsRoute } from './routes/sessions.js';
import { createMeRoute } from './routes/me.js';
import { createGoalsRoute } from './routes/goals.js';
import { createCalendarRoute } from './routes/calendar.js';
import { createProgressBoardRoute } from './routes/progressBoard.js';
import { createReflectionExtrasRoute } from './routes/reflectionExtras.js';
import { createPracticeDaysRoute } from './routes/practiceDays.js';
import { createVideosRoute, createVideoStreamer } from './routes/videos.js';
import { createPhotosRoute } from './routes/photos.js';
import { createVideoCommentsRoute } from './routes/videoComments.js';
import { createCommentsRoute } from './routes/comments.js';
import { createReflectionFeedRoute } from './routes/reflectionFeed.js';
import { createReportsRoute } from './routes/reports.js';
import { createBlocksRoute } from './routes/blocks.js';
import { createRacesRoute } from './routes/races.js';
import { createSharesRoute } from './routes/shares.js';
import { createRaceResultService } from './raceResultService.js';
import { createPracticeAccess } from './practiceAccess.js';
import { createStudyCommentsRoute } from './routes/studyComments.js';
import { createVideoTargetService } from './videoTargetService.js';
import { resolveVideoConfig, resolveStorageConfig } from './config.js';
import { createOrgBillingRoute } from './routes/orgBilling.js';
import { createOrgStorageService } from './orgStorageService.js';
import { createOrgBillingService } from './orgBillingService.js';
import { createStripeClient } from './stripeClient.js';
import { createR2Client } from './storage/r2Client.js';
import { createDriveClient } from './storage/driveClient.js';
import { createMailer } from './mail.js';
import { resolveSubject } from './compatPrincipal.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { runArchive } from './jobs/archive.js';
import { createDriveBackupRunner, runDriveBackup } from './jobs/driveBackup.js';
import { runPurge, purgeById } from './jobs/purgeVideos.js';
import { createOrgCleanupService } from './orgCleanupService.js';
import { createOrgCleanupRoute } from './routes/orgCleanup.js';
import { runPhotoPurge } from './jobs/purgePhotos.js';
import { join } from 'node:path';
import { DELETED_DIR_NAME, saveDeleted } from './deletedData.js';
import { describeError } from './domain/errorLog.js';

// 公開ログに出してよい形(件数だけ)。
const backupSummary = (o) => `summary copied=${o.copied.length} present=${o.present.length} deferred=${o.deferred.length} skipped=${o.skipped.length} failed=${o.failed.length} status=${o.failed.length ? 'fail' : 'ok'}\n`;

// accounts(accountsRepo)があればアカウント API(§10.2)が有効。無い(STORAGE=file)ときは該当パスが 503。
// mailer / baseUrl は確認・再設定メール用(MAIL_PROVIDER 未設定なら log)。authOptions はテスト用の差し替え。
export function createApi({
  legacyMembers = [], // 従来の名簿 [{ family, given, kana }](server/config.js の resolveLegacyMembers)
  dataDir, repo, token, geminiKey, viewUser, viewPassword, accounts, mailer, baseUrl, authOptions = {},
  migrationOrgId, sessions, app, goals, calendar, videoComments, videos, photos, comments, races, shares, blocks, reportMailTo, orgBilling, storageConfig, r2, drive, driveBackup, purgeTimeoutMs, purgeBudgetMs,
  appVersion, // アプリの必須の版(server/appVersionService.js)。無ければ何も必須にしない
}) {
  // 保存の窓口。明示 repo が無ければ dataDir からファイル実装を組み立てる(既存挙動のまま)。
  const store = repo || createFileRepo(dataDir);
  // メール送信(確認・再設定メールと、通報の運営への通知)。
  const apiMailer = mailer || createMailer({ redactToken: process.env.NODE_ENV === 'production' });
  // 組織の保存容量の上限と支払い(025)。orgBilling(orgBillingRepo)は STORAGE=db のときだけ。storageConfig はテスト用の差し替え(省略時は環境変数)。
  const storageCfg = storageConfig ?? resolveStorageConfig(process.env);
  const appBaseUrl = baseUrl || 'http://localhost:8000';
  let cleanup = null; // 契約が終わった組織の、上限を超えた分を消す予定(下で作る)
  const billing = accounts && orgBilling && storageCfg.stripe
    ? createOrgBillingService({
      repo: orgBilling, accounts, priceId: storageCfg.stripe.priceId, baseUrl: appBaseUrl, now: authOptions.now,
      onSynced: (orgId) => { cleanup?.tick(orgId); },
      stripe: createStripeClient({ secretKey: storageCfg.stripe.secretKey, fetch: storageCfg.stripe.fetch }),
    }) : null;
  const orgStorage = accounts && orgBilling
    ? createOrgStorageService({
      repo: orgBilling, accounts, mailer: apiMailer, baseUrl: appBaseUrl, freeBytes: storageCfg.freeBytes, unlimitedOrgIds: storageCfg.unlimitedOrgIds,
      canBuy: !!billing, cleanupPending: (orgId) => cleanup?.pending(orgId) ?? null, now: authOptions.now,
    }) : null;
  const orgBillingRoute = createOrgBillingRoute({ storage: orgStorage, billing, repo: orgBilling, accounts, webhookSecret: storageCfg.stripe?.webhookSecret });
  if (billing && orgStorage && videos && photos && storageCfg.stripe.operatorEmail) {
    cleanup = createOrgCleanupService({
      repo: orgBilling, billing, storage: orgStorage, accounts, videos, photos, mailer: apiMailer, baseUrl: appBaseUrl,
      operatorEmail: storageCfg.stripe.operatorEmail, now: authOptions.now,
      onDeleted: () => { runPurge({ ...purgeDeps, log: purgeLog }).catch(() => {}); purgePhotos(); },
    });
  }
  const orgCleanupRoute = createOrgCleanupRoute({ cleanup, accounts });
  const authRoute = accounts
    ? createAuthRoute({
      accounts, mailer: apiMailer, baseUrl: baseUrl || 'http://localhost:8000', writeToken: token,
      secureCookie: process.env.NODE_ENV === 'production' ? '; Secure' : '', migrationOrgId,
      onUserDeleted: () => { billing?.cancelOrphans().catch(() => {}); }, // 支払っている人の退会: 次の更新で契約を止める
      videos, photos, onVideosReleased: () => { runPurge({ ...purgeDeps, log: purgeLog }).catch(() => {}); purgePhotos(); },
      // 退会で記録が消えた練習日は、動画の撮影対象を残りの記録で判定し直す。
      onSessionsErased: (days) => { for (const d of days) videoTarget?.retargetDay(d.orgId, d.date); }, ...authOptions,
    })
    : unavailableRoute;
  const orgsRoute = accounts
    ? createOrgsRoute({
      accounts, writeToken: token, now: authOptions.now, baseUrl: baseUrl || 'http://localhost:8000', migrationOrgId,
    })
    : async () => false;
  // 組織の練習日ごとの艇・動画・時間窓(Phase 6)。sessions・videos が無ければ 503。
  // 練習日の風軸・タック/ジャイブ・VMG(アプリの地図用。Web 版の画面と同じ計算)。組織・個人・共有の練習日が共用する。
  const analyzeDay = accounts && sessions ? createDayAnalysisService({ sessions }) : null;
  const orgPracticeRoute = createOrgPracticeRoute({ sessions: accounts ? sessions : null, videos: accounts ? videos : null, analyzeDay });
  // 動画の撮影対象の判定(Phase 6)。セッションの確定・更新で練習日ぶんを再判定する。
  const videoTarget = accounts && videos && sessions
    ? createVideoTargetService({ videos, sessions, cfg: resolveVideoConfig(process.env) }) : null;
  // R2(動画の保存先)。r2 引数は {accountId,bucket,accessKeyId,secretAccessKey,fetch?}(テスト用の差し替え。null で未設定)。
  // 省略時は環境変数。未設定なら null で、アップロード系は 503 video_storage_unavailable。
  const videoCfg = resolveVideoConfig(process.env);
  const r2cfg = r2 !== undefined ? r2 : videoCfg.r2;
  const r2Client = r2cfg ? createR2Client({ ...r2cfg, fetch: r2cfg.fetch ?? globalThis.fetch, now: authOptions.now }) : null;
  // Drive(アーカイブ済みの動画)。drive 引数は {clientId,clientSecret,refreshToken,fetch?}(テスト用。null で未設定)。省略時は環境変数。
  const driveCfg = drive !== undefined ? drive : videoCfg.drive;
  const driveClient = driveCfg ? createDriveClient({ ...driveCfg, fetch: driveCfg.fetch ?? globalThis.fetch, now: authOptions.now }) : null;
  // 削除した動画の実体(R2)の後始末。Drive の写しは消さない。応答のあとに 1 本ずつ、退会のあとはまとめて試す(失敗は行を残す。夜間ジョブが拾い直す)。
  const purgeDeps = { videos, r2: r2Client, timeoutMs: purgeTimeoutMs };
  const purgeLog = (m) => console.error(m);
  // 写真の後始末。消すたびに、残っている分もまとめて試す(夜間ジョブも拾い直す)。
  const photoPurgeDeps = { photos, r2: r2Client, now: authOptions.now || Date.now, timeoutMs: purgeTimeoutMs, log: purgeLog };
  const purgePhotos = () => { runPhotoPurge(photoPurgeDeps).catch(() => {}); };
  // 練習の写真(024)。photos が無ければ 503。
  const photosRoute = createPhotosRoute({ photos: accounts ? photos : null, r2: r2Client, getExpiresS: videoCfg.getExpiresS, now: authOptions.now, onDeleted: purgePhotos, quota: orgStorage });
  // 部の Drive への自動バックアップ。設定(GDRIVE_BACKUP_*)がそろったときだけ。
  // 本番はリクエストが無いとマシンが休止するので、自分自身への HTTP リクエスト(下の /api/jobs/drive-backup)として走らせる。
  const backupTarget = driveBackup !== undefined ? driveBackup : videoCfg.backup;
  const selfUrl = videoCfg.jobToken && /^https:/.test(baseUrl ?? '') ? new URL('/api/jobs/drive-backup', baseUrl) : null;
  const backup = accounts && videos && r2Client && driveClient && backupTarget
    ? createDriveBackupRunner({
      run: (onProgress) => runDriveBackup({ videos, r2: r2Client, drive: driveClient, target: backupTarget, staleMs: videoCfg.archiveStaleMs, now: authOptions.now || Date.now, onProgress }),
      wake: selfUrl && (async () => {
        const res = await fetch(selfUrl, { method: 'POST', headers: { authorization: `Bearer ${videoCfg.jobToken}` } });
        if (!res.ok) { await res.body?.cancel(); throw new Error(`status ${res.status}`); }
        for await (const chunk of res.body) void chunk; // 終わるまで読む
      }),
    }) : null;
  // 練習動画(Phase 6)。アップロード(R2 へ直接)・撮影対象の手動修正。videos・sessions が無ければ 503。
  // アップロード完了で撮影対象を判定する(失敗しても完了は成功)。
  const videosRoute = createVideosRoute({
    videos: accounts ? videos : null, sessions: accounts ? sessions : null, r2: r2Client, drive: driveClient, getExpiresS: videoCfg.getExpiresS, now: authOptions.now, putExpiresS: videoCfg.putExpiresS,
    onVideoReady: (id) => { backup?.kick(); return videoTarget?.retargetVideo(id); },
    onOffsetChanged: videoTarget ? (id) => videoTarget.retargetVideo(id) : undefined,
    quota: orgStorage,
    onDeleted: (id) => { purgeById(id, { ...purgeDeps, log: purgeLog }).catch(() => {}); },
  });
  // レースの結果(016)。確定した記録から、フィニッシュ時刻と旋回を計算して保存する(finalize のあと・参加に記録を付けたとき・レースの設定を直したとき)。
  const raceResults = accounts && races && sessions ? createRaceResultService({ races, sessions, now: authOptions.now }) : null;
  // 記録セッション(Phase 3。§10.4)。sessions(sessionsRepo)は STORAGE=db のときだけ。無ければ 503。
  const sessionsRoute = createSessionsRoute({
    sessions: accounts ? sessions : null, accounts, now: authOptions.now, videoTarget,
    onFinalized: raceResults ? (id) => raceResults.onSessionFinalized(id) : null,
  });
  // アプリ向け API の「自分のもの」(Phase 4。§4)。app(appRepo)は STORAGE=db のときだけ。無ければ 503。
  const meRoute = createMeRoute({ app: accounts ? app : null, accounts, now: authOptions.now });
  // 大会(/api/me/events)と組織の目標(/api/orgs/:orgId/goal)。goals(goalsRepo)は STORAGE=db のときだけ。無ければ 503。
  const goalsRoute = createGoalsRoute({ goals: accounts ? goals : null, accounts, now: authOptions.now });
  // ホームのカレンダーと練習日ごとの目標(022)。calendar(calendarRepo)は STORAGE=db のときだけ。無ければ 503。
  const calendarRoute = createCalendarRoute({ calendar: accounts ? calendar : null, accounts, now: authOptions.now });
  // 反省の進捗とコメント(Phase 4。§6)。app が無ければ /api/reflections/* は 503。
  const reflectionExtrasRoute = createReflectionExtrasRoute({ app: accounts ? app : null, accounts, now: authOptions.now });
  // 動画の瞬間コメント(②。③も共用)。videoComments(videoCommentsRepo)は STORAGE=db のときだけ。無ければ 503。
  const videoCommentsRoute = createVideoCommentsRoute({
    repo: accounts ? videoComments : null, accounts, store, now: authOptions.now,
  });
  // 勉強動画(プロ動画)の瞬間コメント(③)。同じ表(scope 'study')。編集・削除は上の videoCommentsRoute。無ければ 503。
  const studyCommentsRoute = createStudyCommentsRoute({
    repo: accounts ? videoComments : null, accounts, now: authOptions.now,
  });
  // 練習日・記録・動画を主体が読めるかの窓口(練習日 API・コメント・通報が共有。規則は domain/comments.js の 1 か所)。
  const practiceAccess = accounts && app && sessions ? createPracticeAccess({ app, sessions, videos, photos, comments, calendar, accounts }) : null;
  // コメントを作るときの、時刻・走り・レースの判定(018。コメントと共有リンクが共用する)。
  const commentMoment = practiceAccess
    ? createCommentMomentService({ sessions, videos, races: accounts ? races : null, access: practiceAccess }) : null;
  // コメント(016。練習日・記録・動画につく)。comments(commentsRepo)は STORAGE=db のときだけ。無ければ 503。
  const commentsRoute = createCommentsRoute({ comments: accounts ? comments : null, access: practiceAccess, accounts, moment: commentMoment, now: authOptions.now });
  // 反省の一覧(018。自分宛てのコメント)。保存値だけを返すので、解析(analyzeDay)も走りの判定(commentMoment)も渡さない。
  // 練習進捗(Web)の、部員に見せた目標と反省・コメント(023)。
  const progressBoardRoute = createProgressBoardRoute({
    comments: accounts ? comments : null, calendar: accounts ? calendar : null, access: practiceAccess, accounts, races: accounts ? races : null, store, legacyMembers,
  });
  const reflectionFeedRoute = createReflectionFeedRoute({
    comments: accounts ? comments : null, access: practiceAccess, accounts, races: accounts ? races : null,
  });
  // 通報(016)。運営への通知は、送り先 reportMailTo(index.js が環境変数 REPORT_MAIL_TO から渡す)があるときだけ。
  const reportsRoute = createReportsRoute({
    comments: accounts ? comments : null, access: practiceAccess, accounts, races: accounts ? races : null, mailer: apiMailer, reportMailTo: reportMailTo || null, now: authOptions.now,
  });
  // ユーザーのブロック(017)。blocks(blocksRepo)は STORAGE=db のときだけ。無ければ 503。隠す側は下の ctx.getBlocked を各ルートが使う。
  const blocksRoute = createBlocksRoute({
    blocks: accounts ? blocks : null, comments: accounts ? comments : null, access: practiceAccess, accounts, races: accounts ? races : null,
    videos: accounts ? videos : null, photos: accounts ? photos : null, videoComments: accounts ? videoComments : null, store, now: authOptions.now,
  });
  // 動画の再生(練習動画・レースに共有した動画・共有リンクの練習日の動画が同じ処理)。
  const videoStreamer = createVideoStreamer({ r2: r2Client, drive: driveClient, getExpiresS: videoCfg.getExpiresS, now: authOptions.now });
  // レース(016)。races(racesRepo)は STORAGE=db のときだけ。無ければ 503。共有した動画の再生は練習動画と同じ処理(createVideoStreamer)。
  const racesRoute = createRacesRoute({
    races: accounts ? races : null, sessions: accounts ? sessions : null, videos: accounts ? videos : null, accounts, results: raceResults,
    streamer: videoStreamer, blocks: accounts ? blocks : null, now: authOptions.now,
  });
  // 練習日の共有リンク(016)。shares(sharesRepo)は STORAGE=db のときだけ。無ければ 503。読める人の規則は domain/comments.js の readableViaShare(通常の練習日 API とは別)。
  const sharesRoute = createSharesRoute({
    shares: accounts ? shares : null, access: practiceAccess, accounts, sessions: accounts ? sessions : null, comments: accounts ? comments : null,
    streamer: videoStreamer, analyzeDay, moment: commentMoment, baseUrl: baseUrl || 'http://localhost:8000', now: authOptions.now,
  });
  // 練習日の器(Phase 4。§7)。app・sessions が無ければ /api/practice-days* は 503。件数(動画・コメント)は videos・comments があるときだけ。
  const practiceDaysRoute = createPracticeDaysRoute({
    app: accounts ? app : null, sessions: accounts ? sessions : null, access: practiceAccess, comments: accounts ? comments : null, analyzeDay, now: authOptions.now,
  });
  // 閲覧ゲート: user/password が両方設定されている時のみ有効。
  // 有効時はランダム秘密を発行し、ログイン成功で Cookie に載せる(パスワードは載せない)。
  const viewEnabled = Boolean(viewUser && viewPassword);
  // 削除した練習の一時保管(DATA_DIR/deleted_data_folder)。dataDir が無い(テストの一部)ときは保管しない。
  const deletedDir = dataDir ? join(dataDir, DELETED_DIR_NAME) : null;
  const trash = deletedDir ? { save: (entry) => saveDeleted(deletedDir, entry, (authOptions.now || Date.now)()) } : null;
  const viewSecret = viewEnabled ? randomBytes(24).toString('hex') : null;
  // 共有ログイン・unlock の失敗の回数(createApi ごと。モジュールに置くと別のサーバ・テストと混ざる)。
  const sharedLoginLimiter = createRateLimiter(SHARED_LOGIN_LIMIT);

  async function api(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    if (!path.startsWith('/api/')) return false;
    const method = req.method;
    const secureCookie = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    // 閲覧セッションを要求するヘルパ。未ログインなら 401 を返して true(処理済み)。
    const requireViewer = () => {
      if (isViewer(req, viewSecret, token)) return false;
      send(res, 401, { error: 'login required' });
      return true;
    };
    // 書き込みを要求するヘルパ。編集モードは廃止し、閲覧ゲート有効時は閲覧ログイン
    // (または編集トークン)、無効時は編集トークンを要求する。未認証なら 401。
    const requireWrite = () => {
      const ok = viewEnabled ? isViewer(req, viewSecret, token) : isAuthorized(req, token);
      if (ok) return false;
      send(res, 401, { error: 'unauthorized' });
      return true;
    };

    // 互換 API の認可(policy.js)用の主体。リクエストごとに1度だけ組み立てる。未ログインは null。
    let subject;
    const getSubject = () => {
      if (subject === undefined) {
        subject = resolveSubject(req, {
          token, viewEnabled, viewSecret, accounts, migrationOrgId, now: (authOptions.now || Date.now)(),
        });
      }
      return subject;
    };

    // この主体がブロックしている人の userId の Set(リクエストごとに 1 回だけ引く)。コメント・動画・レースの一覧・詳細・再生で、その人のものを隠すのに使う。
    // 未ログイン・共有ログインの主体、blocks が無いサーバは空(何も隠さない)。
    let blocked;
    const getBlocked = () => {
      if (blocked === undefined) {
        const s = getSubject();
        blocked = blocks && accounts && s?.kind === 'user' && s.userId != null ? blocks.blockedBy(s.userId) : new Set();
      }
      return blocked;
    };

    const ctx = {
      legacyMembers,
      store, token, geminiKey, viewEnabled, viewSecret, viewUser, viewPassword,
      secureCookie, path, method, requireViewer, requireWrite, getSubject, getBlocked, accounts,
      now: authOptions.now || Date.now, trash, sharedLoginLimiter,
    };

    try {
      if (path === '/api/health') { send(res, 200, { ok: true }); return true; }
      // アプリが開いたときに見る、更新が必須の版(ログイン前にも見るので認証なし)。
      if (path === '/api/app-version' && method === 'GET') {
        send(res, 200, appVersion ? await appVersion.get() : { required: null, minOs: null });
        return true;
      }

      // 夜間アーカイブ(R2→Drive)。GitHub Actions の cron が JOB_TOKEN 付きで呼ぶ。
      if ((path === '/api/jobs/archive' || path === '/api/jobs/drive-backup') && method === 'POST') {
        const given = extractBearer(req);
        const a = Buffer.from(given ?? ''); const b = Buffer.from(videoCfg.jobToken ?? '');
        if (!videoCfg.jobToken || !given || a.length !== b.length || !timingSafeEqual(a, b)) { send(res, 401, { error: 'unauthorized' }); return true; }
        if (!r2Client || !driveClient || !accounts || !videos) { send(res, 503, { error: 'archive_unavailable' }); return true; }
        // 自動バックアップだけ。終わるまで応答を開けておく(長い 1 本の間も、中継に切られないように空行を流す)。
        if (path === '/api/jobs/drive-backup') {
          if (!backup) { send(res, 503, { error: 'backup_unavailable' }); return true; }
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          res.write('\n');
          const beat = setInterval(() => res.write('\n'), 15_000);
          let line = 'summary status=error\n';
          try { line = backupSummary(await backup.start()); } catch (e) { console.error(`[drive-backup] run aborted: ${e?.name ?? 'Error'}`); } finally { clearInterval(beat); }
          res.end(line);
          return true;
        }
        // 1 本ずつ 1 行で流す(1 本の長い無言リクエストにしない)。Actions のログは公開なので、
        // 本文は件数と結果だけ(動画 id・理由は書かない。id と理由はサーバのログにだけ出す)。
        // 最後の行が summary。status=ok 以外なら workflow が失敗にする。
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        let n = 0;
        let out = null;
        // 契約が終わった組織の、上限を超えた分(知らせと、運営者が確認した分の削除)。実体は、次の削除待ちの処理で消える。
        const cleaned = cleanup ? await cleanup.tickAll() : { failed: 0 };
        if (cleaned.failed) res.write(`cleanup failed=${cleaned.failed}\n`);
        // 先に削除待ちの動画の実体を消す。ここで何が起きてもアーカイブは続ける(失敗は purgeFailed に数える)。
        let purge = { purged: 0, failed: 0 };
        try {
          const queued = videos.listPurges().length;
          if (queued > 0) res.write(`purging ${queued}\n`); // 件数だけ(ids は出さない)
          purge = await runPurge({ ...purgeDeps, budgetMs: purgeBudgetMs, log: purgeLog });
          const pp = await runPhotoPurge(photoPurgeDeps);
          purge = { purged: purge.purged + pp.purged, failed: purge.failed + pp.failed };
        } catch (e) {
          console.error(`[purge] run aborted: ${e?.name ?? 'Error'}`);
          purge = { purged: 0, failed: 1 };
        }
        // 取りこぼしたバックアップを拾ってから、古い動画を R2 から消す。
        let backupBad = false;
        if (backup) {
          const beat = setInterval(() => res.write('\n'), 15_000);
          try {
            const b2 = await backup.start();
            backupBad = b2.failed.length > 0;
            res.write(backupSummary(b2).replace('summary', 'backup'));
          } catch (e) { backupBad = true; console.error(`[drive-backup] run aborted: ${e?.name ?? 'Error'}`); } finally { clearInterval(beat); }
        }
        try {
          out = await runArchive({
            videos, r2: r2Client, drive: driveClient, cfg: videoCfg, now: ctx.now,
            onProgress: ({ outcome }) => { n += 1; res.write(`video ${n} ${outcome}\n`); },
          });
        } catch (e) {
          console.error(`[archive] run aborted: ${e?.name ?? 'Error'}`);
        }
        if (!out) { res.end(`summary purged=${purge.purged} purgeFailed=${purge.failed} status=error\n`); return true; }
        for (const f of out.failed) console.warn(`[archive] failed ${f.id}: ${f.reason}`);
        for (const id of out.r2DeleteFailed) console.warn(`[archive] r2 delete failed ${id}`);
        const bad = cleaned.failed > 0 || backupBad || out.failed.length > 0 || out.r2DeleteFailed.length > 0 || purge.failed > 0;
        res.end(`summary archived=${out.archived.length} failed=${out.failed.length} skipped=${out.skipped.length}`
          + ` reclaimed=${out.reclaimed.length} r2DeleteFailed=${out.r2DeleteFailed.length}`
          + ` purged=${purge.purged} purgeFailed=${purge.failed} status=${bad ? 'fail' : 'ok'}\n`);
        return true;
      }

      if (await basemapRoute(req, res, ctx)) return true;
      if (await aiRoute(req, res, ctx)) return true;
      if (await authRoute(req, res, ctx)) return true;
      if (await orgsRoute(req, res, ctx)) return true;
      if (await orgBillingRoute(req, res, ctx)) return true;
      if (await orgCleanupRoute(req, res, ctx)) return true;
      if (await orgPracticeRoute(req, res, ctx)) return true;
      if (await videosRoute(req, res, ctx)) return true;
      if (await photosRoute(req, res, ctx)) return true;
      if (await sessionsRoute(req, res, ctx)) return true;
      if (await meRoute(req, res, ctx)) return true;
      if (await goalsRoute(req, res, ctx)) return true;
      if (await calendarRoute(req, res, ctx)) return true;
      if (await reflectionExtrasRoute(req, res, ctx)) return true;
      if (await videoCommentsRoute(req, res, ctx)) return true;
      if (await studyCommentsRoute(req, res, ctx)) return true;
      if (await commentsRoute(req, res, ctx)) return true;
      if (await reflectionFeedRoute(req, res, ctx)) return true;
      if (await progressBoardRoute(req, res, ctx)) return true;
      if (await reportsRoute(req, res, ctx)) return true;
      if (await blocksRoute(req, res, ctx)) return true;
      if (await racesRoute(req, res, ctx)) return true;
      if (await sharesRoute(req, res, ctx)) return true;
      if (await practiceDaysRoute(req, res, ctx)) return true;
      if (await compatRoute(req, res, ctx)) return true;
      send(res, 404, { error: 'no route' });
      return true;
    } catch (e) {
      // 壊れた JSON(readBody)は 400。旧 API の 400 と同じ { error: 文字列 } の形。
      if (e && e.code === 'bad_json') { send(res, 400, { error: 'bad json' }); return true; }
      // 大きすぎる本文は残りを読み続けず、応答のあとに接続を閉じる。
      if (e && e.code === 'too_large') { send(res, 413, { error: 'too large' }, { connection: 'close' }); return true; }
      // 内部の例外メッセージは利用者へ返さない。ログにも e.message は出さない
      // (入力の断片=パスワード等が入りうる)。例外名とスタックのフレーム行だけ出す。
      const { name, frames } = describeError(e);
      console.error(`[api] ${method} ${path} -> 500: ${name}\n${frames}`);
      send(res, 500, { error: 'internal_error' });
      return true;
    }
  }
  // 退会した人の契約を止めそこねた分を、起動時と 1 時間ごとに試し直す(index.js)。
  // 契約が終わった組織の知らせと、確認済みの削除も進める。
  api.retryBilling = () => { billing?.cancelOrphans().catch(() => {}).then(() => cleanup?.tickAll()); };
  api.cleanup = cleanup; // テスト用
  // 起動のあとに呼ぶ: まだ Drive に写していない動画を拾う。
  api.kickDriveBackup = () => backup?.kick();
  return api;
}

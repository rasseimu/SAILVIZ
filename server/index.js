// server/index.js
// 静的フロント配信 + /api ルーターを兼ねる依存ゼロ HTTP サーバー。
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createApi } from './api.js';
import { serveStatic } from './static.js';
import { setSecurityHeaders } from './securityHeaders.js';
import { respondStaticError } from './domain/errorLog.js';
import { resolveViewGate, resolveLegacyMembers, legacyMembersWarning, resolveSellerName } from './config.js';
import { resolveFeatures } from './features.js';
import { openRepo } from './repos/openRepo.js';
import { createAccountsRepo } from './repos/accountsRepo.js';
import { createSessionsRepo } from './repos/sessionsRepo.js';
import { createAppRepo } from './repos/appRepo.js';
import { createGoalsRepo } from './repos/goalsRepo.js';
import { createCalendarRepo } from './repos/calendarRepo.js';
import { createVideosRepo } from './repos/videosRepo.js';
import { createPhotosRepo } from './repos/photosRepo.js';
import { createVideoCommentsRepo } from './repos/videoCommentsRepo.js';
import { createCommentsRepo } from './repos/commentsRepo.js';
import { createRacesRepo } from './repos/racesRepo.js';
import { createSharesRepo } from './repos/sharesRepo.js';
import { createBlocksRepo } from './repos/blocksRepo.js';
import { createOrgBillingRepo } from './repos/orgBillingRepo.js';
import { createMailer, mailProviderWarning } from './mail.js';
import { createAppVersionService } from './appVersionService.js';
import { DELETED_DIR_NAME, purgeDeleted } from './deletedData.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 8000;
const DATA_DIR = process.env.DATA_DIR || join(ROOT, 'data');
const TOKEN = process.env.SAILVIZ_WRITE_TOKEN || '';
const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
const STORAGE = process.env.STORAGE || 'file'; // file | db
// 閲覧ログインの資格情報は env から解決する(既定値の埋め込みは廃止)。
// 本番で未設定なら resolveViewGate が throw し、起動を止める。
const { viewUser: VIEW_USER, viewPassword: VIEW_PASSWORD } = resolveViewGate(process.env);

// 保存先(ファイル／DB)を STORAGE で切替。db なら sqlite を開いてマイグレーションを当てる。
const { repo, db } = openRepo({ storage: STORAGE, dataDir: DATA_DIR });

// アカウント(§10.2)は SQLite の表を使うので STORAGE=db のときだけ有効。
const accounts = db ? createAccountsRepo({ db }) : null;
// 記録セッション(Phase 3。§10.4)も同じ DB。
const sessions = db ? createSessionsRepo({ db }) : null;
const app = db ? createAppRepo({ db }) : null;
// 大会・組織の目標(016)も同じ DB。
const goals = db ? createGoalsRepo({ db }) : null;
// ホームのカレンダーと練習日ごとの目標(022)も同じ DB。
const calendar = db ? createCalendarRepo({ db }) : null;
// 動画の瞬間コメント(②)も同じ DB。
const videoComments = db ? createVideoCommentsRepo({ db }) : null;
// コメント・通報(016)も同じ DB。
const comments = db ? createCommentsRepo({ db }) : null;
// レース(016)も同じ DB。
const races = db ? createRacesRepo({ db }) : null;
// 練習日の共有リンク(016)も同じ DB。
const shares = db ? createSharesRepo({ db }) : null;
// ユーザーのブロック(017)も同じ DB。
const blocks = db ? createBlocksRepo({ db }) : null;
const videos = db ? createVideosRepo({ db }) : null;
// 練習の写真(024)も同じ DB。
const photos = db ? createPhotosRepo({ db }) : null;
// 組織の保存容量と支払い(025)も同じ DB。
const orgBilling = db ? createOrgBillingRepo({ db }) : null;
// メール送信のアダプタ。MAIL_PROVIDER 未設定は log(確認リンクをログに出すだけ)。brevo は 2026-10-19 に実キーで送受信確認済み。
const MAIL_PROVIDER = process.env.MAIL_PROVIDER || 'log';
// 本番で log のままだとメールが届かない。起動は止めず WARN を1行出す(スモークが拾う)。
const mailWarn = mailProviderWarning({ nodeEnv: process.env.NODE_ENV, provider: process.env.MAIL_PROVIDER, accountsEnabled: !!accounts });
if (mailWarn) console.warn(mailWarn);
const mailer = createMailer({
  provider: MAIL_PROVIDER, redactToken: process.env.NODE_ENV === 'production',
  apiKey: process.env.BREVO_API_KEY, from: process.env.MAIL_FROM,
});
// メールのリンク先(Web の URL)。未設定ならローカル。本番の値の設定は S2.8 のデプロイ手順で扱う。
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`;

// 旧共有ログイン(閲覧ゲート・書込トークン)が属する組織(S2.5-P2)。取込み(importFromFiles)と同じ値。
// STORAGE=db では必須。未設定でも起動は止めず(起動停止は本番 502 の原因になる)、共有ログインが
// 何も読めない・書けない状態になるので WARN を出す。STORAGE=file では使わない。
const MIGRATION_ORG_ID = process.env.MIGRATION_ORG_ID || '';
if (STORAGE === 'db') {
  if (!MIGRATION_ORG_ID) {
    console.warn('[warn] MIGRATION_ORG_ID が未設定です: 共有ログイン(閲覧ゲート・書込トークン)は練習・反省・オーバーレイを何も読めない・書けません。fly secrets set MIGRATION_ORG_ID=<組織ID> を設定してください');
  } else if (accounts) {
    let exists = false;
    let checked = true;
    try { exists = !!accounts.getOrg(MIGRATION_ORG_ID); } catch { checked = false; }
    if (!checked) console.warn('[warn] MIGRATION_ORG_ID の組織を確認できませんでした(起動は続けます): 組織が存在するか確認してください');
    else if (!exists) console.warn('[warn] MIGRATION_ORG_ID の組織が存在しません: 共有ログインは組織のデータに一致しません(組織を作成してから設定してください)');
  }
}

// 従来の名簿(共有ログイン・ファイル版のメンバー候補)。未設定・壊れていても起動は止めない。
const legacy = resolveLegacyMembers(process.env);
const legacyWarn = legacyMembersWarning({ nodeEnv: process.env.NODE_ENV, storage: STORAGE, ...legacy });
if (legacyWarn) console.warn(legacyWarn);

// 凍結した Web の入口(名簿・招待の期限と回数・後任の選択など)。既定は隠す。FEATURE_ACCOUNT_EXTRAS=1 で表示(FZ1)。
const FEATURES = resolveFeatures(process.env);
const SELLER_NAME = resolveSellerName(process.env);

// アプリの更新の必須化。APP_UPDATE_REQUIRED=off で止める(間違って出たとき用)。
const appVersion = createAppVersionService({
  file: join(DATA_DIR, 'app-version.json'), enabled: process.env.APP_UPDATE_REQUIRED !== 'off',
});

const api = createApi({
  dataDir: DATA_DIR, repo, token: TOKEN, geminiKey: GEMINI_KEY,
  viewUser: VIEW_USER, viewPassword: VIEW_PASSWORD,
  accounts, mailer, baseUrl: PUBLIC_BASE_URL, migrationOrgId: MIGRATION_ORG_ID, sessions, app, goals, calendar, videoComments, videos, photos, comments, races, shares, blocks, orgBilling,
  reportMailTo: process.env.REPORT_MAIL_TO || null, // 通報を運営へメールで知らせる送り先。未設定なら送らない(通報は DB に残る)
  legacyMembers: legacy.members, appVersion,
});

const server = createServer(async (req, res) => {
  setSecurityHeaders(res); // API・静的配信・エラーのすべての応答に付ける
  try {
    if (await api(req, res)) return;
    await serveStatic(req, res, ROOT, { features: FEATURES, sellerName: SELLER_NAME });
  } catch (e) {
    respondStaticError(res, e, `${req.method} ${String(req.url || '').split('?')[0]}`);
  }
});

server.listen(PORT, () => {
  console.log(`SailViz on http://localhost:${PORT}  data=${DATA_DIR}  storage=${STORAGE}  accounts=${accounts ? `on mail=${MAIL_PROVIDER}` : 'OFF'}  write=${TOKEN ? 'on' : 'OFF'}  ai=${GEMINI_KEY ? 'on' : 'OFF'}  view-gate=${VIEW_USER && VIEW_PASSWORD ? 'on' : 'OFF'}${STORAGE === 'db' ? `  migration-org=${MIGRATION_ORG_ID ? 'set' : 'OFF'}` : ''}`);
});

// 削除した練習の一時保管(deleted_data_folder)の片付け。起動時と1時間ごとに、削除してから
// 少なくとも1か月たった分(削除した月の翌々月に入った分)を消す。休止から戻ったときも次の回で拾う。
const DELETED_DIR = join(DATA_DIR, DELETED_DIR_NAME);
async function purgeDeletedData() {
  try {
    const removed = await purgeDeleted(DELETED_DIR);
    if (removed.length) console.log(`[info] 削除した練習の保管を片付けました: ${removed.length} 件`);
  } catch (e) {
    console.warn(`[warn] 削除した練習の保管の片付けに失敗: ${e?.message}`);
  }
}
api.retryBilling();
setInterval(() => api.retryBilling(), 60 * 60 * 1000).unref();
// 休止・再起動の前に写しきれなかった動画を拾う(部の Drive への自動バックアップ)。
setTimeout(() => api.kickDriveBackup(), 30_000).unref();
purgeDeletedData();
setInterval(purgeDeletedData, 60 * 60 * 1000).unref();

// 終了時に DB を閉じる(WAL をチェックポイント)。
function shutdown() {
  server.close(() => {
    if (db) { try { db.close(); } catch { /* already closed */ } }
    process.exit(0);
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

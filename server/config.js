// server/config.js
// 環境変数から閲覧ゲートの資格情報を解決する純関数(http/副作用なし → node --test 可能)。
// 旧実装はコードに部内共有アカウントの既定値を埋め込んでいた。これを廃止し、
// 本番(NODE_ENV=production)では SAILVIZ_VIEW_USER / SAILVIZ_VIEW_PASSWORD を必須にする。
// 非本番で未設定なら空文字を返し、ゲート無効(createApi 側で viewEnabled=false)として扱う。
export function resolveViewGate(env = process.env) {
  const viewUser = env.SAILVIZ_VIEW_USER || '';
  const viewPassword = env.SAILVIZ_VIEW_PASSWORD || '';
  if (env.NODE_ENV === 'production' && !(viewUser && viewPassword)) {
    throw new Error(
      '本番では SAILVIZ_VIEW_USER と SAILVIZ_VIEW_PASSWORD が必須です(閲覧ゲートの既定値は廃止しました)',
    );
  }
  return { viewUser, viewPassword };
}

// 従来の名簿(共有ログイン・ファイル版のメンバー候補)。公開リポジトリと静的ファイルに氏名を置かないため、
// 環境変数 LEGACY_MEMBERS_JSON = [{"family","given","kana"}, …] から読む。並び順がそのまま id(m0, m1, …)になる。
// 未設定・壊れた JSON は空、形の違う要素は落とす(起動は止めない)。invalid は値が壊れていたか(起動時の WARN 用)。
export function resolveLegacyMembers(env = process.env) {
  if (!env.LEGACY_MEMBERS_JSON) return { members: [], invalid: false };
  let list;
  try { list = JSON.parse(env.LEGACY_MEMBERS_JSON); } catch { list = null; }
  if (!Array.isArray(list)) return { members: [], invalid: true };
  const text = (v) => (typeof v === 'string' ? v.trim() : '');
  // 3 つのキーだけを取り出す(余分なキーで id・fullName が上書きされないように)。kana は空でもよい。
  const members = list
    .filter((m) => text(m?.family) && text(m?.given) && typeof m.kana === 'string')
    .map((m) => ({ family: text(m.family), given: text(m.given), kana: text(m.kana) }));
  return { members, invalid: members.length !== list.length };
}

// 起動時の WARN 1 行。問題が無ければ null。氏名や値は出さない。
export function legacyMembersWarning({ nodeEnv, storage, members, invalid }) {
  if (invalid) return '[warn] LEGACY_MEMBERS_JSON の形が正しくありません(JSON の配列 [{family, given, kana}]。正しくない分は使いません)';
  if (storage === 'db' && nodeEnv === 'production' && !members.length) {
    return '[warn] LEGACY_MEMBERS_JSON が未設定か空です: 共有ログインの名簿(メンバー候補・進捗の部員一覧)は空になります。fly secrets set で設定してください';
  }
  return null;
}

// 特定商取引法の表示に入れる販売者の氏名。公開リポジトリなので、本番の設定(fly secrets)だけに置く。
export const resolveSellerName = (env = process.env) => (env.SELLER_NAME || '').trim() || null;

// 組織の保存容量の上限と支払い(025)。STORAGE_FREE_GB が無ければ上限なし。Stripe は 3 つと、販売者の名前・運営者のメールがそろったときだけ有効
// (名前の無い特定商取引法の表示や、契約が終わったあとの分を消せない状態のまま、申し込みを受け付けない)。
// 上限をかけない組織: MIGRATION_ORG_ID の組織と、STORAGE_UNLIMITED_ORG_IDS(カンマ区切り)。公開リポジトリなので ID はコードに書かない。
export function resolveStorageConfig(env = process.env) {
  const free = env.STORAGE_FREE_GB ? Number(env.STORAGE_FREE_GB) : null;
  if (free !== null && !(Number.isFinite(free) && free > 0)) throw new Error('STORAGE_FREE_GB は正の数(GB)にしてください');
  return {
    freeBytes: free === null ? null : Math.round(free * 1e9),
    unlimitedOrgIds: [env.MIGRATION_ORG_ID, ...(env.STORAGE_UNLIMITED_ORG_IDS || '').split(',')].map((s) => (s || '').trim()).filter(Boolean),
    stripe: group({ ...env, SELLER_NAME: resolveSellerName(env), OPERATOR_EMAIL: (env.OPERATOR_EMAIL || '').trim() }, { secretKey: 'STRIPE_SECRET_KEY', webhookSecret: 'STRIPE_WEBHOOK_SECRET', priceId: 'STRIPE_PRICE_ID', sellerName: 'SELLER_NAME', operatorEmail: 'OPERATOR_EMAIL' }),
  };
}

// 練習動画(Phase 6)の設定。R2・Drive は、群のキーがすべてそろったときだけ値になる(欠けたら null = 機能オフ)。
// 置き場所のしきい値は設計書 §3。
const group = (env, map) => {
  const out = {};
  for (const [k, name] of Object.entries(map)) {
    if (!env[name]) return null;
    out[k] = env[name];
  }
  return out;
};
export function resolveVideoConfig(env = process.env) {
  const drive = group(env, { clientId: 'GDRIVE_CLIENT_ID', clientSecret: 'GDRIVE_CLIENT_SECRET', refreshToken: 'GDRIVE_REFRESH_TOKEN' });
  return {
    r2: group(env, { accountId: 'R2_ACCOUNT_ID', bucket: 'R2_BUCKET', accessKeyId: 'R2_ACCESS_KEY_ID', secretAccessKey: 'R2_SECRET_ACCESS_KEY' }),
    drive,
    // 自動バックアップの相手。この組織の動画だけを、この共有フォルダ(「<年>練習」の親)へ写す。
    backup: group(env, { orgId: 'GDRIVE_BACKUP_ORG_ID', folderId: 'GDRIVE_BACKUP_FOLDER_ID' }),
    jobToken: env.JOB_TOKEN || null,
    targetRatio: 1.5,
    targetMarginM: 15,
    targetMaxM: 300,
    archiveAfterMs: 14 * 24 * 3600_000, // アップロードから 2 週間は R2 に残す
    archiveStaleMs: 7_200_000,
    putExpiresS: 43_200,
    getExpiresS: 7_200,
  };
}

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

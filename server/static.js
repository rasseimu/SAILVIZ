// server/static.js
// 静的ファイル配信。text 系は charset=utf-8 を明示(serve.py と同じ理由)。
import { readFile, stat } from 'node:fs/promises';
import { join, normalize, extname, sep } from 'node:path';
import { injectFeatureMeta } from './features.js';
import { APP_PATHS } from '../src/routes.js';

const TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
};

export function contentType(pathname) {
  return TYPES[extname(pathname).toLowerCase()] || 'application/octet-stream';
}

// アカウント画面(S2.7)。確認・再設定メールのリンク先 /verify-email・/reset-password と /account を同じ HTML で配信する。
// 招待の参加ページ /join/:code(S2.10)も同じ HTML。
const ACCOUNT_PAGES = new Set(['/account', '/verify-email', '/reset-password']);
export function pagePathFor(pathname) {
  const p = String(pathname).replace(/\/+$/, '');
  if (/^\/join\/[^/]+$/.test(p)) return '/account.html';
  return ACCOUNT_PAGES.has(p) ? '/account.html' : null;
}

// 共有リンクの Web ページ /s/<token>(016)。アプリで開く案内だけの静的な share.html を、どんな token にも同じに返す
// (token が有効かどうか・練習日の情報は出さない)。token は復号も照合もしない(壊れた % でも同じ応答)。
export function sharePageFor(pathname) {
  return /^\/s\/[^/]+\/?$/.test(String(pathname)) ? '/share.html' : null;
}

// 特定商取引法の表示の販売者の氏名。HTML には {{SELLER_NAME}} とだけ書き、配信のときに本番の設定から入れる。
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function serveStatic(req, res, rootDir, { features, sellerName } = {}) {
  const url = new URL(req.url, 'http://localhost');
  // 招待 API が返す url は `/?invite=<code>`(S2.9)。参加ページの正規の形は `/join/<code>` なので、
  // `/` に invite 付きで来たらここへ寄せる(コードは Referer に漏らさない)。
  const invite = url.pathname === '/' ? url.searchParams.get('invite') : null;
  if (invite) {
    res.writeHead(302, { location: `/join/${encodeURIComponent(invite)}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    res.end();
    return;
  }
  const share = sharePageFor(url.pathname);
  let rel = share ?? decodeURIComponent(url.pathname);
  const page = share ? null : pagePathFor(rel);
  if (page) rel = page;
  // 画面のアドレス(/home・/practices など。src/routes.js)は index.html。画面は app.js がアドレスから決める。
  else if (APP_PATHS.has(rel)) rel = '/index.html';
  if (rel === '/' || rel === '') rel = '/index.html';
  const root = normalize(rootDir);
  const full = normalize(join(rootDir, rel));
  if (full !== root && !full.startsWith(root.endsWith(sep) ? root : root + sep)) { res.writeHead(403).end('forbidden'); return; }
  const commerce = full === join(root, 'commerce.html');
  try {
    if (commerce && !sellerName) throw new Error('SELLER_NAME is not set'); // 名前の無い表示は出さない(404)
    const s = await stat(full);
    if (s.isDirectory()) { res.writeHead(403).end('forbidden'); return; }
    let buf = await readFile(full);
    // アカウント画面の HTML だけ機能フラグを差し込む(FZ1)。
    if (page && features?.accountExtras) buf = Buffer.from(injectFeatureMeta(buf.toString('utf8'), features), 'utf8');
    if (commerce) buf = Buffer.from(buf.toString('utf8').replaceAll('{{SELLER_NAME}}', () => escapeHtml(sellerName)), 'utf8');
    const headers = { 'content-type': contentType(full), 'cache-control': 'no-store' };
    // リンクのトークンを Referer で外へ漏らさない
    if (page || share) headers['referrer-policy'] = 'no-referrer';
    if (share || commerce) headers['x-robots-tag'] = 'noindex';
    res.writeHead(200, headers);
    res.end(buf);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
  }
}

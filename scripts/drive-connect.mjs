// scripts/drive-connect.mjs
// 部の Google Drive につなぐ(1 回だけ。自分の Mac で実行する)。
//   node scripts/drive-connect.mjs <OAuth クライアントの JSON> [Fly のアプリ名]
// JSON は Google Cloud の「OAuth クライアント ID(デスクトップ アプリ)」からダウンロードしたもの。
// ブラウザで許可すると、キーを画面に出さずに fly secrets へ渡す(--stage。次のデプロイで反映される)。
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

const [file, app = 'sailviz-sit'] = process.argv.slice(2);
if (!file) { console.error('使い方: node scripts/drive-connect.mjs <クライアントの JSON> [Fly のアプリ名]'); process.exit(1); }
const { client_id: clientId, client_secret: clientSecret } = JSON.parse(readFileSync(file, 'utf8')).installed ?? {};
if (!clientId || !clientSecret) { console.error('「デスクトップ アプリ」の OAuth クライアントの JSON を指定してください'); process.exit(1); }

const state = randomBytes(16).toString('hex');
const verifier = randomBytes(32).toString('base64url');
const server = createServer();
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const redirectUri = `http://127.0.0.1:${server.address().port}`;
const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
  client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'https://www.googleapis.com/auth/drive',
  access_type: 'offline', prompt: 'consent', state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
})}`;
console.log(`ブラウザで開いて許可してください:\n${authUrl}`);

const code = await new Promise((ok, ng) => {
  server.on('request', (req, res) => {
    const q = new URL(req.url, redirectUri).searchParams;
    if (q.get('state') !== state) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('ターミナルに戻ってください。');
    if (q.get('code')) ok(q.get('code')); else ng(new Error(`許可されませんでした: ${q.get('error')}`));
  });
});
server.close();

const res = await fetch('https://oauth2.googleapis.com/token', {
  method: 'POST',
  body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: redirectUri }),
});
const tok = await res.json();
if (!res.ok || !tok.refresh_token) { console.error(`キーを受け取れませんでした: ${tok.error ?? res.status}`); process.exit(1); }

const fly = spawn('fly', ['secrets', 'import', '--stage', '--app', app], { stdio: ['pipe', 'inherit', 'inherit'] });
fly.on('error', () => { console.error('fly コマンドを実行できませんでした'); process.exit(1); });
fly.stdin.end(`GDRIVE_CLIENT_ID=${clientId}\nGDRIVE_CLIENT_SECRET=${clientSecret}\nGDRIVE_REFRESH_TOKEN=${tok.refresh_token}\n`);
fly.on('close', (c) => { console.log(c === 0 ? `つなぎました(${app})。次のデプロイで反映されます。` : 'fly secrets import が失敗しました'); process.exit(c ?? 1); });

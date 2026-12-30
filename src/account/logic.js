// src/account/logic.js
// アカウント画面(S2.7)の純関数。DOM・fetch を使わない(node:test で検証する)。
import { KEEP_DAYS_AFTER_PLAN } from '../storageplan.js';

// パスから画面を決める。/verify-email・/reset-password は確認・再設定メールのリンク先(server/mail.js)。
export function pageModeForPath(pathname) {
  const p = String(pathname || '').replace(/\/+$/, '');
  if (p === '/verify-email') return 'verify';
  if (p === '/reset-password') return 'reset';
  if (/^\/join\/[^/]+$/.test(p)) return 'join';
  return 'account';
}

// /join/:code のコード。無い・不正なら null。(`/?invite=<code>` はサーバが /join/<code> へ 302 で寄せる: server/static.js)
export function inviteCodeFromPath(pathname) {
  const m = /^\/join\/([^/]+)$/.exec(String(pathname || '').replace(/\/+$/, ''));
  if (!m) return null;
  try { return decodeURIComponent(m[1]) || null; } catch { return null; }
}

// 凍結した入口(名簿・招待の期限と回数・後任の選択)を出すか(FZ1)。サーバが差し込む
// <meta name="sailviz-features" content="account-extras"> の content を渡す。無い・別の値なら隠す。
export function accountExtrasFromMeta(content) {
  return String(content || '').split(/[\s,]+/).includes('account-extras');
}

const intOrNull = (s, min, max) => {
  const t = String(s ?? '').trim();
  if (t === '') return { ok: true, value: null };
  if (!/^\d+$/.test(t)) return { ok: false };
  const n = Number(t);
  return n >= min && n <= max ? { ok: true, value: n } : { ok: false };
};

// 招待発行フォームの入力 → POST /api/orgs/:orgId/invites の本文。範囲はサーバ(domain/invites.js)と同じ。
export function parseInviteForm(days, maxUses) {
  const d = intOrNull(days, 1, 365);
  if (!d.ok) return { ok: false, message: '有効日数は 1〜365 の整数にしてください(空なら無期限)' };
  const m = intOrNull(maxUses, 1, 1000);
  if (!m.ok) return { ok: false, message: '使用回数の上限は 1〜1000 の整数にしてください(空なら無制限)' };
  const body = {};
  if (d.value != null) body.expiresInDays = d.value;
  if (m.value != null) body.maxUses = m.value;
  return { ok: true, body };
}

// 招待一覧の「期限・使用回数」表示。
export function inviteLimitLabel(inv, now) {
  const exp = inv.expiresAt == null ? '無期限' : `あと${Math.max(0, Math.ceil((inv.expiresAt - now) / 86400000))}日`;
  const uses = inv.maxUses == null ? `${inv.useCount ?? 0} 回使用(無制限)` : `${inv.useCount ?? 0} / ${inv.maxUses} 回使用`;
  return `${exp}・${uses}`;
}

// 招待の参加(プレビュー・accept)に失敗したときの表示の種類と文言。
export function joinFailureView(status, json) {
  const code = json && json.error && json.error.code;
  if (status === 404) return { kind: 'notfound', message: 'この招待リンクは見つかりません。リンクが正しいか、招待した人に確認してください。' };
  if (status === 401) return { kind: 'login', needsLogin: true, message: 'ログインが必要です。' };
  if (status === 403) return { kind: 'unverified', message: '招待を使うには、先にメールアドレスの確認が必要です。確認メールのリンクを開いてから、このページを開き直してください。' };
  if (status === 410) {
    const why = code === 'invite_expired' ? '有効期限が切れています' : code === 'invite_exhausted' ? '利用上限に達しています' : '失効しています';
    return { kind: 'gone', message: `この招待リンクは${why}。招待した人に新しいリンクを頼んでください。` };
  }
  return { kind: 'error', message: apiErrorMessage(status, json) };
}

// ログイン切れ(401)でログイン表示に落とすときの文言(参加ページ・アカウントページ共通)。
export const SESSION_EXPIRED_MESSAGE = 'ログインの有効期限が切れました。もう一度ログインしてください。';

// 参加ページ・アカウントページの「確認メールを再送」が失敗したときの扱い。401 は参加・プレビュー・アカウントページと同じくログインの案内に落とす(文言は SESSION_EXPIRED_MESSAGE)。
export function resendFailureView(status, json) {
  if (status === 401) return { needsLogin: true };
  return { needsLogin: false, message: apiErrorMessage(status, json) };
}

// ?token=… を取り出す。無い・空なら null。
export function tokenFromSearch(search) {
  const t = new URLSearchParams(String(search || '')).get('token');
  return t ? t : null;
}

// サーバの { error: { message } } を優先し、無ければ状態コードから文言を作る。
export function apiErrorMessage(status, json) {
  const m = json && json.error && typeof json.error.message === 'string' ? json.error.message : '';
  if (m) return m;
  if (!status) return '通信できませんでした。ネットワークを確認してください';
  if (status === 401) return 'ログインが必要です';
  if (status === 403) return '権限がありません';
  if (status === 429) return '試行回数が多すぎます。しばらくしてからやり直してください';
  if (status === 503) return 'アカウント機能は現在使えません(アカウント機能が無効です)';
  if (status >= 500) return 'サーバでエラーが起きました。時間をおいてやり直してください';
  return `処理に失敗しました(${status})`;
}

// GET members の応答を表示用の状態にする。200 以外は「メンバー0人」とは区別してエラーにする。
export function membersView(status, json) {
  if (status !== 200 || !Array.isArray(json)) return { kind: 'error', message: `メンバーを読み込めませんでした。${apiErrorMessage(status, json)}` };
  return { kind: 'list', members: json };
}

// 退会(S2.12): 自分が唯一の管理者の組織と、後任にできるメンバー(自分以外)を出す。
// orgs は GET /api/me の orgs[](isAdmin)、membersByOrg は GET /api/orgs/:orgId/members の応答(組織ID → 配列)。
// メンバー一覧が取れていない組織は含めない(唯一の管理者ならサーバが自動で引き継ぐ。他にメンバーがいなければ管理者不在: H25)。
export function soleAdminOrgs(myUserId, orgs, membersByOrg) {
  const out = [];
  for (const o of Array.isArray(orgs) ? orgs : []) {
    if (!o || o.isAdmin !== true) continue;
    const members = membersByOrg && membersByOrg[o.id];
    if (!Array.isArray(members)) continue;
    const self = members.find((m) => m.userId === myUserId);
    if (self && self.isAdmin !== true) continue; // members では自分が管理者でない(orgs[] と食い違い)
    if (members.some((m) => m.userId !== myUserId && m.isAdmin === true)) continue; // 他にも管理者がいる
    out.push({
      orgId: o.id, orgName: o.name,
      candidates: members.filter((m) => m.userId !== myUserId).map((m) => ({ userId: m.userId, name: m.name })),
    });
  }
  return out;
}

// 管理者の組織のうち、メンバー一覧を取得できなかったもの(後任を選べない。唯一の管理者ならサーバが自動で引き継ぐ)。
export function unloadedAdminOrgs(orgs, membersByOrg) {
  return (Array.isArray(orgs) ? orgs : []).filter((o) => o && o.isAdmin === true && !(membersByOrg && Array.isArray(membersByOrg[o.id])));
}

// メンバー一覧を読めなかった組織の案内文。他に管理者がいるかは分からないので、条件付きで書く(H25)。
export function unloadedNotice(orgName) {
  return `${orgName} のメンバーを読み込めなかったため確認できません。あなたが唯一の管理者の場合は、最も古く紐付いたメンバーへ自動で引き継ぎます(他にメンバーがいなければ管理者不在になります)。`;
}

// 凍結中(FEATURE_ACCOUNT_EXTRAS 未設定)の退会画面の案内文。後任は選ばせない。
// soleAdminOrgs の結果を、他にメンバーがいる組織(自動で引き継がれる)と自分しかいない組織(管理者不在になる: H25)に分ける。
export function frozenSuccessionNotices(sole) {
  const list = Array.isArray(sole) ? sole : [];
  const hasOthers = (s) => Boolean(s.candidates && s.candidates.length);
  const withMembers = list.filter(hasOthers);
  return {
    handover: withMembers.length
      ? '次の組織はあなたが唯一の管理者です。退会すると、最も古く紐付いたメンバーに自動で管理者が引き継がれます: ' + withMembers.map((s) => s.orgName).join('、')
      : null,
    noMember: list.filter((s) => !hasOthers(s)).map((s) => `${s.orgName} には、あなた以外のメンバーがいません(管理者がいなくなります)。`),
  };
}

// この組織の管理者か(GET /api/me の orgs[].isAdmin)。組織の画面で招待カードを出すかの判定に使う。
export function isOrgAdmin(orgs, orgId) {
  return (Array.isArray(orgs) ? orgs : []).some((o) => o && o.id === orgId && o.isAdmin === true);
}

export function displayName(name) {
  return typeof name === 'string' && name.trim() ? name : '(名前なし)';
}

// DELETE /api/me の本文。successors は後任を選んだ組織だけ(選ばなければサーバが最も古く紐付いたメンバーへ自動で引き継ぐ)。
export function buildDeleteBody(password, choices) {
  if (typeof password !== 'string' || password === '') return bad('パスワードを入力してください');
  const successors = {};
  for (const [orgId, userId] of Object.entries(choices || {})) if (typeof userId === 'string' && userId) successors[orgId] = userId;
  const body = { password };
  if (Object.keys(successors).length) body.successors = successors;
  return { ok: true, body };
}

const MIN_PASSWORD = 8;
const looksLikeEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '').trim());
const bad = (message) => ({ ok: false, message });

export function checkNewPassword(password, confirm) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) return bad(`パスワードは${MIN_PASSWORD}文字以上にしてください`);
  if (password !== confirm) return bad('確認用のパスワードが一致しません');
  return { ok: true };
}

// 送信前の簡易チェック(最終判断はサーバ)。
export function checkRegisterForm(f) {
  if (!looksLikeEmail(f.email)) return bad('メールアドレスの形式が正しくありません');
  const pw = checkNewPassword(f.password, f.password);
  if (!pw.ok) return pw;
  if (!String(f.name || '').trim()) return bad('氏名を入力してください');
  if (!String(f.affiliationText || '').trim()) return bad('所属を入力してください');
  if (!f.agreed) return bad('利用規約等への同意が必要です');
  return { ok: true };
}

// 1行を区切り文字(タブ優先、無ければカンマ)で分ける。"…" で囲めばカンマを含められる。
function splitLine(line) {
  const sep = line.includes('\t') ? '\t' : ',';
  const out = []; let cur = ''; let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i += 1; } else if (ch === '"') quoted = false; else cur += ch;
    } else if (ch === '"' && cur.trim() === '') { quoted = true; cur = ''; } else if (ch === sep) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

// 名簿のテキスト(列: 氏名, メール, 旧名簿の氏名)を PUT roster の行に変換する。
// 先頭のヘッダ行(1列目が氏名/name かつ 2列目がメール/email)と空行は読み飛ばす。空なら空の名簿(全員を外す)。
export function parseRosterText(text) {
  const lines = String(text || '').split(/\r?\n/);
  const rows = [];
  let first = true;
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    const cells = splitLine(lines[i]);
    if (first) {
      first = false;
      if (/^(氏名|name)$/i.test(cells[0]) && /^(メール|メールアドレス|e-?mail)$/i.test(cells[1] || '')) continue;
    }
    if (!cells[0]) return bad(`${i + 1} 行目: 氏名が空です`);
    rows.push({ name: cells[0], email: cells[1] || null, legacyName: cells[2] || null });
  }
  return { ok: true, rows };
}

const cell = (v) => (v == null ? '' : /[",\t\n]/.test(v) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
export function rosterToText(rows) {
  return (rows || []).map((r) => [r.name, r.email, r.legacyName].map(cell).join(',')).join('\n');
}

// ---- 組織管理(/account#org) ----

// 上限を超えた分を消す期限の日付(期限はその日いっぱい)。
const deadlineDate = (ms) => jpDate(ms - 1);

// 運営者のページ(/account#cleanup)の 1 件(GET /api/operator/cleanups)。
export function cleanupView(c) {
  return {
    title: c.orgName || '組織',
    lines: [
      `期限: ${deadlineDate(c.deleteAt)}`,
      `今の量: ${gbText(c.usedBytes)}(残す量は ${gbText(c.keepBytes)} まで)`,
      `消すもの: 古い順に、動画 ${c.remove.videos} 本・写真 ${c.remove.photos} 枚(${gbText(c.remove.bytes)})`,
      c.noticed ? '管理者への最後の知らせ: 送信済み' : '管理者への最後の知らせ: まだ(送るまで「予定どおり消す」は選べません)',
      c.decision === 'delete' ? '選んだこと: 予定どおり消す(期限を過ぎた夜に消します)' : c.decision === 'wait' ? '選んだこと: 待つ(選び直すまで消しません)' : '選んだこと: まだ(選ぶまで消しません)',
    ],
    canDelete: c.noticed && c.decision !== 'delete',
    canWait: c.decision !== 'wait',
  };
}

// 表示する組織。preferredId が所属組織にあればそれ、無ければ先頭(GET /api/me の orgs は紐付いた順)。所属なしは null。
export function pickOrg(orgs, preferredId) {
  const list = (Array.isArray(orgs) ? orgs : []).filter((o) => o && o.id);
  return list.find((o) => o.id === preferredId) || list[0] || null;
}

const gbText = (n) => { const v = Number(n) / 1e9; return `${v >= 100 || Number.isInteger(v) ? Math.round(v) : v.toFixed(1)}GB`; };

// 保存容量のカード(GET /api/orgs/:id/storage と、管理者だけ GET …/billing)を表示用の状態にする。
// action は 'checkout'(申し込む)| 'portal'(支払いの管理)| null。
const jpDate = (ms) => (ms ? new Date(ms).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'long', day: 'numeric' }) : '');
// アカウントのページの「支払い中の容量の追加」の 1 行(GET /api/billing/mine の 1 件)。
export function payingText(s) {
  const d = jpDate(s.periodEnd);
  const name = `「${s.orgName || '組織'}」`;
  if (s.status !== 'active' && s.status !== 'trialing') return `${name}: 支払いを確認できませんでした。`;
  if (s.cancelAtPeriodEnd) return `${name}: ${d ? `${d} に` : ''}終わります。`;
  return `${name}${d ? `: 次の更新日は ${d}` : ''}`;
}

export function storageView(storage, billing) {
  if (!storage || typeof storage.usedBytes !== 'number') return null;
  const limited = typeof storage.limitBytes === 'number';
  const usage = limited ? `${gbText(storage.usedBytes)} / ${gbText(storage.limitBytes)}` : gbText(storage.usedBytes);
  const percent = limited && storage.limitBytes > 0 ? Math.min(100, Math.round((storage.usedBytes / storage.limitBytes) * 100)) : null;
  const note = storage.cleanup ? `${deadlineDate(storage.cleanup.deleteAt)} を過ぎても ${gbText(storage.cleanup.keepBytes)} を超えている分は、古い動画と写真から消えます。必要なものは、それまでにアプリから保存してください。`
    : storage.state === 'full' ? '容量がいっぱいです。新しい動画と写真はアップロードできません。今あるものは消えません。要らない動画や写真を消すと、その分空きます。'
    : storage.state === 'near' ? '残りが少なくなっています。いっぱいになると、新しい動画と写真をアップロードできません。今あるものは消えません。' : '';
  const sub = billing?.subscription;
  const out = { usage, percent, state: storage.state, note, plan: '', action: null, actionLabel: '' };
  if (sub?.open) {
    const d = jpDate(sub.periodEnd);
    out.plan = sub.status === 'past_due' || sub.status === 'unpaid' ? '支払いを確認できませんでした。カードの情報を確かめてください。'
      : sub.cancelAtPeriodEnd ? `容量の追加は${d ? ` ${d} に` : ''}終わります。そのあと ${KEEP_DAYS_AFTER_PLAN} 日たっても無料の上限を超えている分は、古い動画と写真から消すことがあります。必要なものは、それまでに保存してください。`
        : `容量を追加しています${d ? `(次の更新日: ${d})` : ''}。`;
    if (sub.mine) { out.action = 'portal'; out.actionLabel = '支払いの管理・解約'; } else out.plan += ' 支払いを管理できるのは、申し込んだ人だけです。';
  } else if (billing?.available) {
    out.plan = `容量を ${gbText(billing.plan.limitBytes)} に増やせます。月 ${Number(billing.plan.priceYen).toLocaleString('ja-JP')} 円(税込)で、1 か月ごとに自動で更新します。いつでも解約でき、支払い済みの期間の終わりまで使えます。契約中は、日数がたっても動画と写真を消しません。契約が終わって ${KEEP_DAYS_AFTER_PLAN} 日たっても無料の上限を超えている分は、古いものから消すことがあります。`;
    out.action = 'checkout'; out.actionLabel = '容量の追加を申し込む';
  }
  return out;
}

export function orgRoleLabel(isAdmin) {
  return isAdmin === true ? '管理者' : 'メンバー';
}

// メールアドレス変更フォームの送信前チェック(最終判断はサーバ: PATCH /api/me)。
export function checkEmailChange(current, next) {
  const v = String(next || '').trim();
  if (!looksLikeEmail(v)) return bad('メールアドレスの形式が正しくありません');
  if (v.toLowerCase() === String(current || '').trim().toLowerCase()) return bad('今と同じメールアドレスです');
  return { ok: true, email: v };
}

// PATCH /api/me(メール変更)の本文。今のパスワードが必須(加工せずそのまま送る)。
export function buildEmailChangeBody(current, next, password) {
  const c = checkEmailChange(current, next);
  if (!c.ok) return c;
  if (typeof password !== 'string' || password === '') return bad('今のパスワードを入力してください');
  return { ok: true, body: { email: c.email, password } };
}

// 表示中の組織の切り替えボタン用。所属が 1 つ以下なら切り替える先が無いので空(ボタンを出さない)。
// 切り替えは表示だけの選択で、データの所属・権限は変わらない。
export function orgSwitchItems(orgs, activeId) {
  const list = (Array.isArray(orgs) ? orgs : []).filter((o) => o && o.id);
  if (list.length <= 1) return [];
  return list.map((o) => ({ id: o.id, name: o.name, active: o.id === activeId }));
}

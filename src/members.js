// 部員の名簿(@メンション・進捗の部員一覧・議事録の照合の候補)。
// 氏名はこのファイルにもリポジトリにも置かない(静的ファイルは未ログインでも読める)。

// ===== 名簿の出どころ =====
// サーバーが読み書きの主体と同じ判定で決めて返す(GET /api/members。server/orgMembers.js)。
// 個人アカウントでログインしていれば、表示中の組織に所属するアカウントが名簿。
// 共有パスワードでのログイン・アカウント機能が無い版(ファイル保存)では、サーバーの環境変数の名簿(従来の名簿)。
// 名簿の1人は { id, fullName, displayName, family, given, kana }。
//   fullName    = 記録(反省の people・進捗・ロードマップ)のキー。組織の名簿で「旧名簿の氏名」を設定した人は
//                 その名前を使い続け、既存の記録を引き継ぐ。それ以外はアカウント名
//   displayName = 画面に出す名前(アカウント名)
//   given       = @メンションで本文に書く名前、kana = 読み(従来の名簿と結び付いた人だけ。無ければ '')

// 従来の名簿 [{ family, given, kana }] に id と fullName を付与する。
export function legacyMemberList(members = []) {
  return members.map((m, i) => {
    const fullName = `${m.family} ${m.given}`;
    return { id: `m${i}`, fullName, displayName: fullName, ...m };
  });
}

// 組織のメンバー [{userId, name, legacyName}] → 名簿。名前の無い人は除き、同じキーは先の人を残す。
// 旧名簿の氏名が従来の名簿(legacyMembers)の人と一致すれば、その姓・名・読みを使う(@メンション・議事録の照合用)。
// それ以外はアカウント名を空白で姓と名に分ける(空白が無ければ全体を名とし、姓は '')。
export function orgRoster(members, legacyMembers = []) {
  const legacy = new Map(legacyMemberList(legacyMembers).map((m) => [m.fullName, m]));
  const out = [];
  const seen = new Set();
  for (const m of Array.isArray(members) ? members : []) {
    const name = typeof m?.name === 'string' ? m.name.trim() : '';
    const legacyName = typeof m?.legacyName === 'string' ? m.legacyName.trim() : '';
    const fullName = legacyName || name;
    if (!fullName || seen.has(fullName)) continue;
    seen.add(fullName);
    const old = legacyName ? legacy.get(legacyName) : null;
    const parts = (name || fullName).split(/\s+/);
    out.push({
      id: String(m.userId ?? fullName),
      fullName,
      displayName: name || fullName,
      family: old ? old.family : (parts.length > 1 ? parts[0] : ''),
      given: old ? old.given : (parts.length > 1 ? parts.slice(1).join(' ') : parts[0]),
      kana: old ? old.kana : '',
    });
  }
  return out;
}

// 画面の今の名簿。サーバーから読み込むまで(読み込めないときも)空。null で空に戻す(ログアウトなど)。
let currentRoster = [];
export function setMemberRoster(list) {
  currentRoster = Array.isArray(list) ? list : [];
}
export function memberList() {
  return currentRoster.map((m) => ({ ...m }));
}

// 記録のキー(fullName)を画面に出す名前にする。名簿に無ければキーのまま。
export function memberLabel(fullName, list = memberList()) {
  return list.find((m) => m.fullName === fullName)?.displayName ?? fullName;
}

// カタカナ→ひらがな(名簿由来の読みを正規化する保険)。
export function toHiragana(s) {
  return String(s).replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

// @に続く入力(query)で部員を絞り込む。ひらがな読み・下の名前・姓・フルネーム・表示名の前方一致。
// query が空なら全員。大文字カタカナ入力もひらがなに寄せ、英字は大文字・小文字を区別しない。読み・姓が無い人('')はその項目では一致しない。
export function filterMembers(query, list = memberList()) {
  const q = toHiragana(String(query || '').trim()).toLowerCase();
  if (!q) return list;
  const starts = (s) => !!s && toHiragana(s).toLowerCase().startsWith(q);
  // 表示名(アカウント名)の名の部分でも一致させる(旧名簿の氏名で結び付いた人は given が旧名簿のもの)
  const words = (s) => String(s || '').trim().split(/\s+/);
  return list.filter((m) => starts(m.kana) || starts(m.given) || starts(m.family)
    || starts(m.fullName) || starts(m.displayName) || words(m.displayName).some(starts));
}

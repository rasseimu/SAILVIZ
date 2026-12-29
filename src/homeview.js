// src/homeview.js
// ホーム画面(直近の練習・全体目標・使い方ガイド)の純関数群。DOM 非依存(node:test で検証する)。
// 練習は /api/summaries の要約(summary.js の practiceSummary)、目標は roadmap オーバーレイを入力にする。
import { formatKt, formatDuration, formatWindDeg } from './daysummaryview.js';
import { roadmapProgress } from './roadmapstore.js';
import { icon } from './icons.js';
import { APP_GUIDE, APP_STORE_URL } from './appguide.js';

// 部全体の目標は roadmap オーバーレイの予約キーに置く(部員のキーはフルネームなので衝突しない)。
// 形は部員エントリと同じ {goal, milestones} にして、DB の行分解(overlayRows.js)をそのまま通す。
export const TEAM_GOAL_KEY = '__team__';

export function teamGoalOf(roadmap) {
  const g = roadmap && roadmap[TEAM_GOAL_KEY] && roadmap[TEAM_GOAL_KEY].goal;
  return typeof g === 'string' ? g : '';
}

export function setTeamGoal(roadmap, text) {
  const prev = (roadmap && roadmap[TEAM_GOAL_KEY]) || {};
  return { ...roadmap, [TEAM_GOAL_KEY]: { milestones: [], ...prev, goal: String(text).trim() } };
}

// 練習日時(trackedAt)が最も新しい練習。日時の無い練習は日時のある練習より後ろ。無ければ null。
export function latestPractice(items) {
  let best = null;
  for (const it of Array.isArray(items) ? items : []) {
    if (!it) continue;
    if (!best) { best = it; continue; }
    const a = typeof it.trackedAt === 'number' ? it.trackedAt : -Infinity;
    const b = typeof best.trackedAt === 'number' ? best.trackedAt : -Infinity;
    if (a > b) best = it;
  }
  return best;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function safeColor(c) {
  return typeof c === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(c) ? c : '#888';
}

const stat = (label, value) =>
  `<div class="hs-stat"><span class="hs-stat-label">${escapeHtml(label)}</span><span class="hs-stat-value">${value}</span></div>`;

function bestBoat(e) {
  if (!e || !e.ok) return '—';
  const v = e.value;
  return `<span class="hs-swatch" style="background:${safeColor(v.color)}"></span>${escapeHtml(v.name)}`
    + `<small>（${escapeHtml(formatKt(v.vmgMps))}）</small>`;
}

// 直近の練習カードの中身。ボタンは data-home-action で app.js が拾う(open: 練習を開く / summary: サマリを開く)。
export function recentPracticeHtml(item) {
  if (!item) {
    return '<p class="hs-empty">まだ保存済みの練習がありません。「練習データ」から GPS を読み込んで保存すると、ここに直近の練習が表示されます。</p>'
      + '<div class="hs-actions"><button type="button" class="hs-btn hs-btn-primary" data-home-action="practices">練習データへ</button></div>';
  }
  const ds = item.daySummary;
  const stats = [
    stat('トラック', `${item.trackCount ?? 0}艇`),
    stat('反省', `${item.reflectionCount ?? 0}件`),
    stat('動画', `${item.videoCount ?? 0}本`),
  ];
  if (ds) {
    const o = ds.overall || {};
    if (typeof o.durationMs === 'number') stats.unshift(stat('練習時間', escapeHtml(formatDuration(o.durationMs))));
    stats.push(stat('推定風軸', o.windAxis && o.windAxis.ok ? escapeHtml(formatWindDeg(o.windAxis.value.deg)) : '—'));
  }
  const best = ds && ds.comparison
    ? '<div class="hs-best">'
      + `<div><span class="hs-best-label">クローズVMG最高</span>${bestBoat(ds.comparison.bestUpwind)}</div>`
      + `<div><span class="hs-best-label">ランニングVMG最高</span>${bestBoat(ds.comparison.bestDownwind)}</div>`
      + '</div>'
    : '';
  return `<div class="hs-recent-title">${icon('navigation')} ${escapeHtml(item.label || item.name || '')}</div>`
    + (item.wind ? `<div class="hs-wind">${icon('wind')} ${escapeHtml(item.wind)}</div>` : '')
    + `<div class="hs-stats">${stats.join('')}</div>`
    + best
    + (ds ? '' : '<p class="hs-note">この練習はまだサマリが保存されていません。開いて保存するとサマリが表示されます。</p>')
    + '<div class="hs-actions">'
    + `<button type="button" class="hs-btn hs-btn-primary" data-home-action="open">練習を開く</button>`
    + (ds ? `<button type="button" class="hs-btn" data-home-action="summary">${icon('bar-chart-2')} サマリを見る</button>` : '')
    + '</div>';
}

// 部員ごとの大目標と段階の進み具合(目標を書いた部員だけ)。members は members.js の memberList()。
export function memberGoalsHtml(roadmap, members) {
  const rows = [];
  for (const m of Array.isArray(members) ? members : []) {
    const e = roadmap && roadmap[m.fullName];
    if (!e || typeof e.goal !== 'string' || !e.goal.trim()) continue;
    const { done, total } = roadmapProgress(Array.isArray(e.milestones) ? e.milestones : []);
    rows.push('<li class="hs-member-goal">'
      + `<span class="hs-member-name">${escapeHtml(m.displayName ?? m.fullName)}</span>`
      + `<span class="hs-member-text">${escapeHtml(e.goal)}</span>`
      + (total ? `<span class="hs-member-prog">${done}/${total} 段階</span>` : '')
      + '</li>');
  }
  if (!rows.length) return '<p class="hs-note">部員の目標はまだ登録されていません(進捗管理 → 目標ロードマップから登録できます)。</p>';
  return `<ul class="hs-member-goals">${rows.join('')}</ul>`;
}

// Web の使い方。nav は押したときに開く画面(data-home-nav。app.js の NAV_ACTIONS のキー)。more は「くわしく」で開く細かい説明。
export const GUIDE_STEPS = [
  { icon: 'folder', title: '練習データを取り込む', nav: 'home',
    text: '「新規練習」を押し、各艇の GPS ログ(CSV)を読み込みます。動画フォルダを選ぶと、練習時間内の動画も取り込めます。' },
  { icon: 'map', title: '軌跡を再生する', nav: 'home',
    text: '地図の上で全艇の軌跡を同時に再生し、「サマリ」で練習全体の数字を確認します。',
    more: ['「速度」は、各艇の速度の推移を1つのグラフに重ねます。赤い縦線が再生中の時刻です。',
      'ホイールか −/+ で、表示する時間の幅を変えられます(初期は20秒)。パネルはドラッグで動かせ、右下の角で大きさを変えられます。',
      '背景と下バーは推定した走りの種類です。薄い灰色がクローズ、橙がリーチング(横風)、濃い灰色がランニングです。',
      '速度は、GPS の位置の変化から求めています(前後±5秒の平均)。'] },
  { icon: 'award', title: 'VMG で艇を比べる', nav: 'home',
    text: '「VMG」を ON にすると、30秒ごとに、風上・風下へいちばん速く進んだ艇が光ります。風軸は GPS からの推定値か手動の設定で、実測値ではありません。',
    more: ['勝率は、比較に参加した時間のうち、その艇が最良だった割合です。',
      'タック(T)とジャイブ(G)の位置には、地図にピンが立ちます。',
      'パネルには、減速が小さかったタックとジャイブが3本ずつ並びます。押すと、その3秒前へ移動します。',
      '減速がほぼ 0 のタックは、誤検出として自動で外します。ほかの誤検出は、下バーで区間を選び、右クリックの「タック/ジャイブを除外」で外せます。'] },
  { icon: 'edit-3', title: '反省を書く', nav: 'home',
    text: '「反省を追加」で目標・課題・発見を書き、「保存」で部内に共有します。議事録からまとめて取り込むこともできます。' },
  { icon: 'trending-up', title: '進捗と目標を見る', nav: 'progress',
    text: '左の目標を押すと、その日の反省とコメントに移動します。反省はクローズやランニングなどの種類で絞れます。段階ごとの達成は、目標ロードマップで管理します。' },
  { icon: 'film', title: 'プロ動画で勉強する', nav: 'study',
    text: '一覧から動画を選んで再生します。「今の位置にコメント」で、その瞬間にコメントを残せます。',
    more: ['動画フォルダ(練習動画)の中の「プロ動画」「コーチング(beta)」フォルダの動画が並びます。', 'コメントは、組織のメンバーが同じ瞬間に見られます。動画はサーバーに送りません。'] },
  { icon: 'tool', title: 'セッティングを比べる', nav: 'dashboard',
    text: '艇ごとのリグ設定と風速を並べ、速かった日の設定を再現します。' },
  { icon: 'building-2', title: '組織とメンバーを管理する', href: '/account#org',
    text: 'メールアドレスの変更、組織の追加、招待リンクの発行と失効ができます。' },
];

const appStepHtml = (st, storeUrl) => '<li class="hs-app-step">'
  + `<img class="hs-app-shot" src="${escapeHtml(st.shot.src)}" alt="${escapeHtml(st.shot.alt)}" width="603" height="1311" loading="lazy" />`
  + `<div class="hs-app-body"><h4>${escapeHtml(st.title)}</h4>`
  + (st.text ? `<p>${escapeHtml(st.text)}</p>` : '')
  + (st.note ? `<p class="hs-app-note">${escapeHtml(st.note)}</p>` : '')
  + (st.store && storeUrl ? `<a class="hs-btn hs-btn-primary hs-store" href="${escapeHtml(storeUrl)}" target="_blank" rel="noopener">App Store で開く</a>` : '')
  + '</div></li>';

// アプリの使い方(画面の画像つき)。flow のまとまりは、番号と矢印(styles.css)で順番を示す。
export function appGuideHtml(groups = APP_GUIDE, storeUrl = APP_STORE_URL) {
  return groups.map((g) => {
    const tag = g.flow ? 'ol' : 'ul';
    return `<section class="hs-app-group"><h3>${escapeHtml(g.title)}${g.beta ? ' <span class="hs-beta">beta</span>' : ''}</h3>`
      + `<${tag} class="hs-app-steps${g.flow ? ' hs-app-flow' : ''}">${g.steps.map((st) => appStepHtml(st, storeUrl)).join('')}</${tag}>`
      + (g.tips ? `<dl class="hs-app-tips">${g.tips.map((t) => `<div><dt>${escapeHtml(t.title)}</dt><dd>${escapeHtml(t.text)}</dd></div>`).join('')}</dl>` : '') + '</section>';
  }).join('');
}

export function guideHtml(steps = GUIDE_STEPS) {
  return '<ul class="hs-guide">' + steps.map((s) => {
    const target = s.href
      ? `<a class="hs-guide-link" href="${escapeHtml(s.href)}">開く ${icon('arrow-right')}</a>`
      : `<button type="button" class="hs-guide-link" data-home-nav="${escapeHtml(s.nav)}">開く ${icon('arrow-right')}</button>`;
    const more = s.more
      ? `<details class="hs-guide-more"><summary>くわしく</summary><ul>${s.more.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul></details>` : '';
    return '<li class="hs-guide-step">'
      + `<div class="hs-guide-title">${icon(s.icon)} ${escapeHtml(s.title)}</div>`
      + `<p>${escapeHtml(s.text)}</p>${more}${target}</li>`;
  }).join('') + '</ul>';
}

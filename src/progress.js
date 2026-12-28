// src/progress.js
// #progress-screen に「横タブ(全て＋名簿) × 目標変化/課題進捗(3段階)/風速別発見/解決量推移グラフ」を描画。
// 反省(真実源)は全練習ファイルから集め、進捗段階は sailviz.progress オーバーレイで持つ。
import { memberList, memberLabel } from './members.js';
import {
  loadProgress, saveProgress, setIssueStage, setGoalDone, setTextOverride,
  addComment, removeComment, hasAiComment, summarize, setCardDeleted, commentName, canRemoveComment, commentKey,
} from './progressstore.js';
import { renderChart } from './chartview.js';
import { icon } from './icons.js';
import { generateAiComments } from './aicomment.js';
import { generatePeerComments } from './peerlearning.js';
import { geminiGenerate } from './gemini.js';
import { loadRoadmap } from './roadmapstore.js';
import { stepperHtml } from './roadmap.js';
import { SOURCES } from './references/todaiyacht.js';
import { WIND_BANDS, classifyWindBand } from './windband.js';
import { loadWindKnowledge, saveWindKnowledge } from './windknowledgestore.js';
import { generateWindKnowledge } from './windknowledge.js';

const $ = (id) => document.getElementById(id);
const STAGES = [{ v: 0, label: '未着手' }, { v: 1, label: '取組中' }, { v: 2, label: '解決' }];
const FIELD_LABEL = { goal: '目標', issue: '課題', discovery: '発見' };

// 各 item に風速帯を付与する。text の語を優先し、無ければ反省の実測風速で判定。
export function annotateItemsWithBand(items, reflections) {
  const speedById = new Map();
  for (const r of reflections) if (r?.id != null) speedById.set(r.id, r.wind?.speed ?? null);
  return items.map((it) => ({ ...it, band: classifyWindBand(it.text, speedById.get(it.reflId)) }));
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// 出典のリンクは保存データ(サーバ)から来るので、http(s) だけをリンクにする(ほかは書名だけ出す)。
export const safeRefLink = (link) => (typeof link === 'string' && /^https?:\/\//i.test(link) ? link : null);
function fmtDate(ms) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ms));
}
// コメント用の短い日時(例 08-31 14:20)。
function fmtDateTime(ms) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Tokyo', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  }).format(new Date(ms));
}
const HIDE_COMMENTS_KEY = 'sailviz.progress.hideComments';
const COMMENT_NAME_KEY = 'sailviz.progress.commentName'; // 前に選んだコメントの名前(このブラウザだけ)

// loadProgressData/saveProgressData を注入すると保存フォルダのファイルへ永続化できる。
// 未指定時は従来どおり localStorage のみ(単体でも動く)。
export function createProgress({
  loadEntries,
  viewer = () => null, // 進捗を読んだアカウントの ID(progressstore.js の canRemoveComment)
  loadProgressData = async () => loadProgress(),
  saveProgressData = async (obj) => saveProgress(obj),
  loadRoadmapData = async () => loadRoadmap(),
  onEditRoadmap = () => {},
} = {}) {
  let reflections = [];   // 全練習の反省を平坦化
  let locked = new Set(); // 自分では消せない反省の ID(カードの × を出さない)
  let known = null;       // 読み込んだ時点のコメント(これに無いものは、この画面で足した自分のコメント)
  let progress = {};      // sailviz.progress
  let roadmapData = {};   // sailviz.roadmap(目標の変化枠の「ロードマップ」表示用・読み取り専用)
  let selected = 'all';   // 'all' | fullName
  let chart = null;
  let editing = null;     // 編集中の `${reflId}:${field}`(null=非編集)
  let commenting = null;  // コメント入力中の `${reflId}:${field}`(null=非入力)
  let goalView = 'changes'; // 目標の変化枠の表示 'changes'(目標の変化) | 'roadmap'(現在地ステッパー・一時状態)
  let entriesLoading = false; // 練習(反省)読込中=true。軽量なロードマップ枠を先に描画するための一時状態。
  const selectedCards = new Set(); // AIコメント対象に選んだカード `${reflId}:${field}`(一時的・保存しない)
  const savedCommentName = () => { try { return globalThis.localStorage?.getItem(COMMENT_NAME_KEY) ?? null; } catch { return null; } };
  let hideComments = (() => { try { return globalThis.localStorage?.getItem(HIDE_COMMENTS_KEY) === '1'; } catch { return false; } })();

  // 進捗の保存はUIを止めないよう非同期・投げっぱなし。失敗(名簿外の名前で断られた等)は画面に出し、
  // サーバの内容を読み直す(手元の内容のままだと以後の保存も断られ続け、再読込で編集が消えるため)。
  function persist() {
    Promise.resolve(saveProgressData(progress)).catch((e) => {
      console.error('進捗の保存に失敗', e);
      const st = $('progress-save-status');
      if (st) st.textContent = `保存できませんでした(${e?.message || e})。読み直しました`;
      render().catch((err) => console.error('進捗の読み直しに失敗', err));
    });
  }

  // 全エントリの反省を平坦化。id で重複排除(先勝ち)＝保存済みファイルと
  // 現在の未保存 state を両方渡しても二重計上しない。
  function allReflections(entries) {
    const out = [];
    const seen = new Set();
    for (const e of entries) {
      for (const r of (e.project?.reflections || [])) {
        if (r.id != null && seen.has(r.id)) continue;
        if (r.id != null) seen.add(r.id);
        out.push(r);
      }
    }
    return out;
  }

  function renderNav() {
    const nav = $('progress-nav');
    const items = [{ key: 'all', label: '全て' }, ...memberList().map((m) => ({ key: m.fullName, label: m.displayName ?? m.fullName }))];
    nav.innerHTML = items.map((it) =>
      `<button type="button" class="dashboard-nav-item${it.key === selected ? ' active' : ''}" data-key="${esc(it.key)}">${esc(it.label)}</button>`
    ).join('');
    nav.querySelectorAll('.dashboard-nav-item').forEach((btn) =>
      btn.addEventListener('click', () => {
        if (selected === btn.dataset.key) return;
        selected = btn.dataset.key;
        selectedCards.clear(); // 部員を切り替えたらカード選択はリセット
        renderNav();
        renderBody();
      }));
  }

  // 現在選択に対応する部員データ(全ては合算表示)。
  function memberBuckets(sum) {
    if (selected === 'all') return Object.entries(sum.byMember); // [ [name, bucket], ... ]
    return sum.byMember[selected] ? [[selected, sum.byMember[selected]]] : [];
  }

  // 目標の変化枠の「ロードマップ」表示(読み取り専用)。編集は「目標ロードマップの変更」画面で。
  // 特定部員=その人の大目標＋現在地ステッパー。全て=段階を持つ部員のみ名前付きで縦に並べる。
  function roadmapPanelHtml() {
    // 段階の下の小目標を読み取り専用でインデント表示(子を持つ段階のみ)。
    const childBreakdownHtml = (ms) => {
      const rows = ms.filter((m) => (m.children || []).length).map((m) => {
        const items = m.children.map((c) =>
          `<li class="pq-rm-child${c.done ? ' pq-rm-child-done' : ''}">${icon(c.done ? 'check-square' : 'square')} ${esc(c.title)}</li>`).join('');
        return `<div class="pq-rm-stage"><div class="pq-rm-stage-title">${esc(m.title)}</div><ul class="pq-rm-childlist">${items}</ul></div>`;
      }).join('');
      return rows ? `<div class="pq-rm-children">${rows}</div>` : '';
    };
    const one = (name, withName) => {
      const e = roadmapData[name] || {};
      const ms = e.milestones || [];
      const goal = e.goal ? `<span class="pq-rm-goal">${icon('target')} ${esc(e.goal)}</span>` : '';
      const head = withName
        ? `<div class="pq-rm-name">${esc(memberLabel(name))}${goal}</div>`
        : (goal ? `<div class="pq-rm-name">${goal}</div>` : '');
      // 単一部員表示のみ小目標の内訳を出す(全員表示は俯瞰のステッパーのみ)。
      const breakdown = withName ? '' : childBreakdownHtml(ms);
      return `<div class="pq-rm-member">${head}${stepperHtml(ms)}${breakdown}</div>`;
    };
    if (selected === 'all') {
      const names = memberList().map((m) => m.fullName).filter((n) => (roadmapData[n]?.milestones || []).length);
      return names.length ? names.map((n) => one(n, true)).join('') : '<p>(ロードマップ未設定)</p>';
    }
    return one(selected, false);
  }

  // 名前接頭辞＋編集可能テキスト(表示 or 入力)を返す。field ∈ {goal,issue,discovery}。
  function editable(field, reflId, name, text) {
    const prefix = selected === 'all' ? `<span class="et-name">${esc(memberLabel(name))}：</span>` : '';
    if (editing === `${reflId}:${field}`) {
      return `${prefix}<textarea class="edit-input" rows="1" data-refl="${esc(reflId)}" data-field="${field}">${esc(text)}</textarea>`
        + `<button class="edit-save writes-json" data-refl="${esc(reflId)}" data-field="${field}">保存</button>`
        + '<button class="edit-cancel">取消</button>';
    }
    return `${prefix}<span class="et-text">${esc(text)}</span>`
      + `<button class="edit-btn" data-refl="${esc(reflId)}" data-field="${field}" title="編集" aria-label="編集">${icon('edit-2')}</button>`;
  }

  // カード要素の属性(選択キー＋選択中クラス)。field ∈ {goal,issue,discovery}。
  // baseClass にカード種別の基底クラスを渡す。
  function cardAttrs(field, reflId, baseClass) {
    const sel = selectedCards.has(`${reflId}:${field}`) ? ' card-selected' : '';
    return `class="${baseClass}${sel}" data-card-key="${esc(reflId)}:${field}"`;
  }

  // カード右上角の削除(ゴミ箱行き)ボタン。field ∈ {goal,issue,discovery}。
  function cardDelBtn(field, reflId) {
    if (locked.has(String(reflId))) return '';
    return `<button class="card-del writes-json" data-delcard-field="${field}" data-delcard-refl="${esc(reflId)}" title="削除">×</button>`;
  }

  // 指定カード(reflId×field)に既にAI生成コメントが付いているか。
  function hasAnyAi(reflId, field) {
    return (progress?.[reflId]?.comments?.[field] || []).some((c) => c.ai);
  }

  // コメント吹き出しアイコン。クリックで入力欄を開く。非表示設定時は出さない。
  function commentIcon(field, reflId) {
    if (hideComments) return '';
    return `<button class="comment-btn" data-cfield="${field}" data-crefl="${esc(reflId)}" title="コメント" aria-label="コメント">${icon('message-square')}</button>`;
  }

  // カード内容の下に積むコメント一覧＋(入力中なら)入力欄。field ∈ {goal,issue,discovery}。
  // コメントの名前の選択(名簿から。前に選んだ名前が名簿にあれば初期値)。入力中の欄にだけ出す。
  function commentNameSelect() {
    const roster = memberList();
    const name = commentName(roster, savedCommentName());
    const placeholder = roster.length ? '名前' : '名簿に名前がありません';
    return `<select class="comment-name" aria-label="名前"><option value="">${placeholder}</option>${
      roster.map((m) => `<option value="${esc(m.fullName)}"${m.fullName === name ? ' selected' : ''}>${esc(m.displayName ?? m.fullName)}</option>`).join('')}</select>`;
  }

  function commentSection(field, reflId, comments) {
    if (hideComments) return '';
    const list = (comments || []).map((c, i) => {
      const badge = c.ai ? `<span class="comment-ai-badge" title="AI生成">${icon('cpu')}</span>` : '';
      // 出典: 新形式は refs 配列(複数可)、旧形式は単一 link/title。
      const refs = c.refs || (c.ai && (c.link || c.title) ? [{ link: c.link || null, title: c.title }] : []);
      let link = '';
      if (c.ai && refs.length) {
        const parts = refs.map((r) => (safeRefLink(r.link)
          ? `<a class="comment-ref-link" href="${esc(r.link)}" target="_blank" rel="noopener">${esc(r.title || '参考')}</a>`
          : `<span class="comment-ref-src">${esc(r.title || '参考')}</span>`));
        link = ` <span class="comment-refs">（出典: ${parts.join('、')}）</span>`;
      }
      const who = c.author ? `<span class="comment-author">${esc(memberLabel(c.author))}</span>` : '';
      return `<div class="comment-row${c.ai ? ' comment-ai' : ''}"><span class="comment-when">${fmtDateTime(c.ts)}${canRemoveComment(c, viewer(), !!known && !known.has(commentKey(reflId, field, c)))
        ? `<button class="comment-del writes-json" data-cfield="${field}" data-crefl="${esc(reflId)}" data-cidx="${i}" title="削除">×</button>` : ''}</span>`
        + `${badge}${who}<span class="comment-text">${esc(c.text)}${link}</span></div>`;
    }).join('');
    const input = commenting === `${reflId}:${field}`
      ? `<div class="comment-input-row">${commentNameSelect()}<textarea class="comment-input" rows="1" data-cfield="${field}" data-crefl="${esc(reflId)}" placeholder="コメントを入力"></textarea>`
        + `<button class="comment-save writes-json" data-cfield="${field}" data-crefl="${esc(reflId)}">追加</button>`
        + '<button class="comment-cancel">取消</button></div>'
      : '';
    return (list || input) ? `<div class="comment-block">${list}${input}</div>` : '';
  }

  function renderBody() {
    const sum = summarize(reflections, progress);
    const content = $('progress-content');
    const buckets = memberBuckets(sum);

    const goalsHtml = buckets.flatMap(([name, b]) => b.goals.map((g) =>
      `<div ${cardAttrs('goal', g.reflId, 'goal-card')}>${cardDelBtn('goal', g.reflId)}<div class="gc-head"><span class="gr-date">${fmtDate(g.dateMs)}</span>`
      + `<span class="gc-head-right">${commentIcon('goal', g.reflId)}`
      + `<input type="checkbox" class="writes-json" data-goal="${esc(g.reflId)}" ${g.done ? 'checked' : ''} /></span></div>`
      + `<div class="gc-body">${editable('goal', g.reflId, name, g.text)}</div>`
      + `${commentSection('goal', g.reflId, g.comments)}</div>`)).join('');

    const issuesHtml = buckets.flatMap(([name, b]) => b.issues.map((it) =>
      `<div ${cardAttrs('issue', it.reflId, 'issue-card')}>${cardDelBtn('issue', it.reflId)}<div class="ic-top"><span class="ic-date">${fmtDate(it.dateMs)}</span>`
      + `<span class="ic-text">${editable('issue', it.reflId, name, it.text)}</span>${commentIcon('issue', it.reflId)}</div>`
      + `<span class="stage-toggle">${STAGES.map((s) =>
        `<button data-issue="${esc(it.reflId)}" data-stage="${s.v}" class="writes-json${it.stage === s.v ? ' active' : ''}">${s.label}</button>`).join('')}</span>`
      + `${commentSection('issue', it.reflId, it.comments)}</div>`)).join('') || '<p>(課題なし)</p>';

    // 風速ビンごとに発見を集約(全ビン + unknown)。
    const binOrder = [...WIND_BANDS, { key: 'unknown', label: '風速不明' }];
    const discHtml = binOrder.map((bin) => {
      const items = buckets.flatMap(([name, b]) => (b.discoveriesByBin[bin.key] || []).map((d) =>
        `<li ${cardAttrs('discovery', d.reflId, 'disc-card')}>${cardDelBtn('discovery', d.reflId)}${editable('discovery', d.reflId, name, d.text)}${commentIcon('discovery', d.reflId)}`
        + `${commentSection('discovery', d.reflId, d.comments)}</li>`));
      return items.length ? `<div class="wind-bin"><strong>${bin.label}</strong><ul>${items.join('')}</ul></div>` : '';
    }).join('') || '<p>(発見なし)</p>';

    const goalToggle = '<span class="pq-goal-toggle">'
      + `<button class="pq-gv-btn${goalView === 'changes' ? ' active' : ''}" data-goalview="changes">目標の変化</button>`
      + `<button class="pq-gv-btn${goalView === 'roadmap' ? ' active' : ''}" data-goalview="roadmap">ロードマップ</button></span>`;
    const goalBody = goalView === 'roadmap'
      ? `<div class="pq-roadmap">${roadmapPanelHtml()}</div>`
        + `<div class="pq-roadmap-edit"><button type="button" class="pq-roadmap-edit-btn" data-roadmap-edit>${icon('target')} 目標ロードマップを変更</button></div>`
      : `<div class="goal-cards">${goalsHtml || '<p>(目標なし)</p>'}</div>`;

    const loadingBanner = entriesLoading
      ? '<div class="pq-loading"><span class="pq-spinner"></span>練習データを集計中…</div>' : '';
    content.innerHTML =
      loadingBanner
      + `<section class="progress-section pq-goals"><div class="pq-goals-head"><h3>目標の変化</h3>${goalToggle}</div>${goalBody}</section>`
      + `<section class="progress-section pq-issues"><h3>課題の進捗</h3>${issuesHtml}</section>`
      + `<section class="progress-section pq-disc"><h3>風速別の発見</h3>${discHtml}</section>`
      + `<section class="progress-section pq-chart"><h3>解決量の推移</h3><div id="progress-chart-wrap"><canvas id="progress-chart"></canvas></div></section>`;

    renderTrash(sum);
    wireBody();
    renderChartFor(sum);
  }

  // ゴミ箱(削除済みカード)はグリッド外のフッター #progress-trash に描画。
  // 現在の選択(部員)でフィルタし、各行に「復元」を付ける。空なら中身なし(CSSで非表示)。
  function renderTrash(sum) {
    const el = $('progress-trash');
    if (!el) return;
    const items = sum.trash.filter((t) => selected === 'all' || t.name === selected);
    if (!items.length) { el.innerHTML = ''; return; }
    const rows = items.map((t) =>
      `<li class="trash-row"><span class="trash-kind">${FIELD_LABEL[t.field] || ''}</span>`
      + `<span class="trash-when">${fmtDate(t.dateMs)}</span>`
      + (selected === 'all' ? `<span class="et-name">${esc(memberLabel(t.name))}：</span>` : '')
      + `<span class="trash-text">${esc(t.text)}</span>`
      + `<button class="card-restore" data-restore-field="${t.field}" data-restore-refl="${esc(t.reflId)}">復元</button></li>`).join('');
    el.innerHTML = `<div class="pq-trash"><h3>${icon('trash-2')} ゴミ箱 (${items.length})</h3><ul class="trash-list">${rows}</ul></div>`;
    el.querySelectorAll('.card-restore').forEach((btn) =>
      btn.addEventListener('click', () => {
        progress = setCardDeleted(progress, btn.dataset.restoreRefl, btn.dataset.restoreField, false);
        persist();
        renderBody();
      }));
  }

  function wireBody() {
    const content = $('progress-content');

    // 目標の変化枠の「目標の変化 / ロードマップ」表示切替(一時状態・保存しない)。
    content.querySelectorAll('.pq-gv-btn').forEach((btn) =>
      btn.addEventListener('click', () => {
        if (goalView === btn.dataset.goalview) return;
        goalView = btn.dataset.goalview;
        renderBody();
      }));

    // ロードマップ表示の下の「変更」→ 編集画面へ遷移(閲覧は誰でも、保存は編集モード)。
    // 特定部員を選択中ならその部員を、全て表示なら未指定で開く。
    content.querySelectorAll('[data-roadmap-edit]').forEach((btn) =>
      btn.addEventListener('click', () => onEditRoadmap(selected === 'all' ? null : selected)));

    // カードの余白クリックでAIコメント対象を選択トグル。既存の操作要素
    // (ボタン・入力欄・リンク)へのクリックは選択に影響しない。
    content.querySelectorAll('[data-card-key]').forEach((card) =>
      card.addEventListener('click', (e) => {
        if (e.target.closest('button, input, textarea, a')) return;
        const key = card.dataset.cardKey;
        if (selectedCards.has(key)) selectedCards.delete(key);
        else selectedCards.add(key);
        renderBody();
      }));

    content.querySelectorAll('button[data-issue]').forEach((btn) =>
      btn.addEventListener('click', () => {
        progress = setIssueStage(progress, btn.dataset.issue, Number(btn.dataset.stage));
        persist();
        renderBody();
      }));
    content.querySelectorAll('input[data-goal]').forEach((cb) =>
      cb.addEventListener('change', () => {
        progress = setGoalDone(progress, cb.dataset.goal, cb.checked);
        persist();
        renderBody();
      }));

    // 内容に合わせて高さを自動調整(全文が見える可変ボックス)。
    const autogrow = (el) => { el.style.height = 'auto'; el.style.height = `${el.scrollHeight}px`; };

    // 編集: ✎で入力に切替 → 保存/取消。Enter=保存(Shift+Enterで改行), Esc=取消。
    content.querySelectorAll('.edit-btn').forEach((btn) =>
      btn.addEventListener('click', () => {
        editing = `${btn.dataset.refl}:${btn.dataset.field}`;
        renderBody();
        const input = content.querySelector('.edit-input');
        if (input) { input.focus(); input.select(); autogrow(input); }
      }));
    const commit = (input) => {
      progress = setTextOverride(progress, input.dataset.refl, input.dataset.field, input.value);
      persist();
      editing = null;
      renderBody();
    };
    content.querySelectorAll('.edit-save').forEach((btn) =>
      btn.addEventListener('click', () => {
        const input = content.querySelector('.edit-input');
        if (input) commit(input);
      }));
    content.querySelectorAll('.edit-cancel').forEach((btn) =>
      btn.addEventListener('click', () => { editing = null; renderBody(); }));

    // コメント: 💬で入力欄を開く → 追加/取消。Enter=追加(Shift+Enterで改行), Esc=取消。
    content.querySelectorAll('.comment-btn').forEach((btn) =>
      btn.addEventListener('click', () => {
        commenting = `${btn.dataset.crefl}:${btn.dataset.cfield}`;
        renderBody();
        const input = content.querySelector('.comment-input');
        if (input) { input.focus(); autogrow(input); }
      }));
    // 名前(名簿から選ぶ)が無ければ追加しない。選んだ名前は次の入力の初期値に覚える。
    const addC = (input) => {
      const sel = content.querySelector('.comment-name');
      const author = sel?.value || '';
      if (!author) { sel?.classList.add('comment-name-missing'); sel?.focus(); return; }
      try { globalThis.localStorage?.setItem(COMMENT_NAME_KEY, author); } catch { /* noop */ }
      const ms = Date.now();
      progress = addComment(progress, input.dataset.crefl, input.dataset.cfield, input.value, ms, { author });
      persist();
      commenting = null;
      renderBody();
    };
    content.querySelectorAll('.comment-save').forEach((btn) =>
      btn.addEventListener('click', () => {
        const input = content.querySelector('.comment-input');
        if (input) addC(input);
      }));
    content.querySelectorAll('.comment-name').forEach((sel) =>
      sel.addEventListener('change', () => sel.classList.remove('comment-name-missing')));
    content.querySelectorAll('.comment-cancel').forEach((btn) =>
      btn.addEventListener('click', () => { commenting = null; renderBody(); }));
    content.querySelectorAll('.comment-input').forEach((input) => {
      autogrow(input);
      input.addEventListener('input', () => autogrow(input));
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); addC(input); }
        else if (e.key === 'Escape') { e.preventDefault(); commenting = null; renderBody(); }
      });
    });
    content.querySelectorAll('.comment-del').forEach((btn) =>
      btn.addEventListener('click', () => {
        progress = removeComment(progress, btn.dataset.crefl, btn.dataset.cfield, Number(btn.dataset.cidx));
        persist();
        renderBody();
      }));

    // カード削除(角の赤バツ): 確認の上でゴミ箱へ(真実源は書き換えず復元可能)。
    content.querySelectorAll('.card-del').forEach((btn) =>
      btn.addEventListener('click', () => {
        const field = btn.dataset.delcardField;
        const label = FIELD_LABEL[field] || 'カード';
        if (!globalThis.confirm(`この${label}カードを削除しますか？（ゴミ箱から復元できます）`)) return;
        progress = setCardDeleted(progress, btn.dataset.delcardRefl, field, true);
        persist();
        renderBody();
      }));
    content.querySelectorAll('.edit-input').forEach((input) => {
      autogrow(input);
      input.addEventListener('input', () => autogrow(input));
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commit(input); }
        else if (e.key === 'Escape') { e.preventDefault(); editing = null; renderBody(); }
      });
    });
  }

  function renderChartFor(sum) {
    const canvas = $('progress-chart');
    if (!canvas) return;
    if (chart) { try { chart.destroy(); } catch { /* noop */ } chart = null; }
    const key = selected === 'all' ? 'all' : selected;
    const added = sum.issueAddedSeries[key] || [];
    const resolved = sum.resolutionSeries[key] || [];
    if (!added.length && !resolved.length) return;

    // x範囲: 最初の反省 → 今日。累計線は from で y=0、末尾に to(今日)で最終値を足し、
    // 階段線が最初の反省から今日まで伸びるようにする。
    const to = Date.now();
    const from = sum.firstDateMs[key]
      ?? Math.min(...[added, resolved].flatMap((s) => (s.length ? [s[0].dateMs] : [])));
    const toLine = (pts) => {
      if (!pts.length) return [{ x: from, y: 0 }, { x: to, y: 0 }];
      const body = pts.map((p) => ({ x: p.dateMs, y: p.value }));
      return [{ x: from, y: 0 }, ...body, { x: to, y: pts[pts.length - 1].value }];
    };
    const datasets = [
      {
        label: '課題追加(累計)',
        data: toLine(added),
        borderColor: '#f59e0b', backgroundColor: '#f59e0b', stepped: true, tension: 0,
      },
      {
        label: '課題解決(累計)',
        data: toLine(resolved),
        borderColor: '#1558d6', backgroundColor: '#1558d6', stepped: true, tension: 0,
      },
    ];
    chart = renderChart(canvas, { datasets, from, to, mini: false, yBeginAtZero: true, fmtX: (ms) => fmtDate(ms).slice(5) });
  }

  // コメント非表示チェックボックス(静的要素なので一度だけ配線)。
  let hideWired = false;
  function wireHideComments() {
    if (hideWired) return;
    const cb = $('progress-hide-comments');
    if (!cb) return;
    hideWired = true;
    cb.checked = hideComments;
    cb.addEventListener('change', () => {
      hideComments = cb.checked;
      commenting = null;
      try { globalThis.localStorage?.setItem(HIDE_COMMENTS_KEY, hideComments ? '1' : '0'); } catch { /* noop */ }
      renderBody();
    });
  }

  // ローカル参考資料(PDF/テキスト)を取得して base64 化(Gemini inline 直送用)。日本語ファイル名は encodeURI。
  async function loadFileBase64(path) {
    const res = await fetch(encodeURI(path));
    if (!res.ok) throw new Error(`参考資料の取得失敗 ${res.status}: ${path}`);
    const buf = new Uint8Array(await res.arrayBuffer());
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < buf.length; i += chunk) {
      bin += String.fromCharCode.apply(null, buf.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  // AIコメント一括生成のコントロール(静的要素なので一度だけ配線)。
  let aiWired = false;
  function wireAiControls() {
    if (aiWired) return;
    const btn = $('progress-ai-generate');
    const status = $('progress-ai-status');
    if (!btn) return;
    aiWired = true;
    btn.addEventListener('click', async () => {
      // APIキーはサーバに隠されているため入力不要。編集モード(認証)なら誰でも生成できる。
      // 表示中バケットの全カードを (reflId, field, text) に平坦化。
      const sum = summarize(reflections, progress);
      const buckets = memberBuckets(sum);
      const allItems = [];
      for (const [, b] of buckets) {
        for (const g of b.goals) allItems.push({ reflId: g.reflId, field: 'goal', text: g.text });
        for (const it of b.issues) allItems.push({ reflId: it.reflId, field: 'issue', text: it.text });
        for (const bin of Object.values(b.discoveriesByBin)) {
          for (const d of bin) allItems.push({ reflId: d.reflId, field: 'discovery', text: d.text });
        }
      }
      // コメント対象の決定:
      //  (1) 選択あり     : 選択カードのみ。
      //  (2) 選択なし・部員: AIコメント未付与のカードのみ。
      //  (3) 選択なし・全て: 全カード(screeningが拾ったものだけコメント＝ピックアップ)。
      let items;
      if (selectedCards.size > 0) {
        items = allItems.filter((x) => selectedCards.has(`${x.reflId}:${x.field}`));
      } else if (selected !== 'all') {
        items = allItems.filter((x) => !hasAnyAi(x.reflId, x.field));
      } else {
        items = allItems;
      }
      // ピア学習の対象は未解決の goal/issue のみ。既存の対象集合(items)と同じカードに限定する。
      const targetKeys = new Set(items.map((x) => `${x.reflId}:${x.field}`));
      const peerItems = [];
      for (const [, b] of buckets) {
        for (const g of b.goals) {
          if (!g.done && targetKeys.has(`${g.reflId}:goal`)) peerItems.push({ reflId: g.reflId, field: 'goal', text: g.text });
        }
        for (const it of b.issues) {
          if (it.stage !== 2 && targetKeys.has(`${it.reflId}:issue`)) peerItems.push({ reflId: it.reflId, field: 'issue', text: it.text });
        }
      }

      const bandItems = annotateItemsWithBand(items, reflections);
      const cached = loadWindKnowledge();
      const digest = cached?.bandBullets || null;

      btn.disabled = true;
      status.textContent = '生成中…(参考文献とチームの解決事例を照合します)';
      try {
        // 参考文献系統(PDF)とピア学習系統(チーム履歴)を並走。片方の失敗はもう片方を止めない。
        const [refSug, peerSug] = await Promise.all([
          generateAiComments({ items: bandItems, sources: SOURCES, loadFileBase64, digest })
            .catch((e) => { console.error('参考文献コメント生成に失敗', e); return []; }),
          generatePeerComments({ items: peerItems, reflections, progress, geminiGenerate, digest })
            .catch((e) => { console.error('ピアコメント生成に失敗', e); return []; }),
        ]);
        const suggestions = [...refSug, ...peerSug];
        let added = 0;
        const now = Date.now();
        for (const s of suggestions) {
          if (hasAiComment(progress, s.reflId, s.field, s.url)) continue;
          progress = addComment(progress, s.reflId, s.field, s.comment, now,
            { ai: true, url: s.url, refs: s.refs });
          added += 1;
        }
        if (added) persist();
        status.textContent = `${added}件のコメントを追加しました`;
        renderBody();
      } catch (e) {
        console.error('AIコメント生成に失敗', e);
        status.textContent = '生成に失敗しました(キーや通信を確認)';
      } finally {
        btn.disabled = false;
      }
    });
  }

  let kbWired = false;
  function wireKnowledgeControls() {
    if (kbWired) return;
    const rebuildBtn = $('progress-kb-rebuild');
    const viewBtn = $('progress-kb-view');
    const status = $('progress-kb-status');
    const modal = $('kb-modal');
    const body = $('kb-modal-body');
    const dl = $('kb-modal-download');
    if (!rebuildBtn) return;
    kbWired = true;

    rebuildBtn.addEventListener('click', async () => {
      rebuildBtn.disabled = true;
      status.textContent = '風速帯ノートを分析中…';
      try {
        const res = await generateWindKnowledge({
          reflections, progress, sources: SOURCES, geminiGenerate, nowMs: Date.now(),
        });
        saveWindKnowledge(res);
        const p = res.stats.perBand;
        status.textContent = `更新しました(微風${p.bihuu}・中風${p.chuu}・強風${p.kyou}・爆風${p.baku} 件)`;
      } catch (e) {
        console.error('風速帯ノートの再構築に失敗', e);
        status.textContent = '再構築に失敗しました(通信を確認)';
      } finally {
        rebuildBtn.disabled = false;
      }
    });

    let kbUrl = null;
    viewBtn.addEventListener('click', () => {
      const cached = loadWindKnowledge();
      if (!cached) { status.textContent = 'まだノートがありません。先に再構築してください'; return; }
      body.textContent = cached.md;
      if (kbUrl) URL.revokeObjectURL(kbUrl);
      kbUrl = URL.createObjectURL(new Blob([cached.md], { type: 'text/markdown' }));
      dl.href = kbUrl;
      modal.hidden = false;
    });
    $('kb-modal-close').addEventListener('click', () => { modal.hidden = true; });
  }

  async function render() {
    // 1st pass: 軽量オーバーレイ(進捗・ロードマップ)を先に取得し、骨組みを即描画。
    // 保存済み全練習の読込(重い)を待たずにロードマップ枠が見えるようにする。
    const content = $('progress-content');
    if (content) content.innerHTML = '<div class="pq-loading pq-loading-full"><span class="pq-spinner"></span>読み込み中…</div>';
    progress = await loadProgressData();
    known = new Set(Object.entries(progress || {}).flatMap(([id, e]) => Object.entries(e?.comments || {})
      .flatMap(([f, list]) => (Array.isArray(list) ? list.map((c) => commentKey(id, f, c)) : []))));
    roadmapData = await loadRoadmapData();
    reflections = [];
    entriesLoading = true;
    renderNav();
    renderBody();
    // 2nd pass: 練習(反省)を読み込み、集計部を反映。
    const entries = await loadEntries();
    reflections = allReflections(entries);
    locked = new Set(entries.flatMap((e) => e.locked || []).map(String));
    entriesLoading = false;
    wireHideComments();
    wireAiControls();
    wireKnowledgeControls();
    renderNav();
    renderBody();
  }

  return { render };
}

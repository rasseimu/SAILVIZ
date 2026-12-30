// src/progress.js
// #progress-screen「練習進捗管理」。左に目標、右に練習日ごとの反省とコメント(どちらも新しい順)。
// 中身は 2 つを合わせる: アプリとこの画面で書いた目標・反省(board。部員に見せた分)と、
// 練習に入っている以前の目標・課題・発見(loadEntries + sailviz.progress オーバーレイ)。
import { memberList, memberLabel } from './members.js';
import {
  loadProgress, saveProgress, setGoalDone, setTextOverride, setKinds,
  addComment, updateComment, removeComment, summarize, setCardDeleted, commentName, canRemoveComment, commentKey,
} from './progressstore.js';
import { KINDS, kindLabel, buildDays, filterDays, noteDates, dayLabel, jstYmd } from './progressboard.js';
import { icon } from './icons.js';
import { loadRoadmap } from './roadmapstore.js';
import { stepperHtml } from './roadmap.js';

const $ = (id) => document.getElementById(id);
const FIELD_LABEL = { goal: '目標', issue: '課題', discovery: '発見' };
const TEXT_MAX = 1000; // サーバの validateCommentText と同じ
const COMMENT_NAME_KEY = 'sailviz.progress.commentName'; // 前に選んだコメントの名前(このブラウザだけ)

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// 出典のリンクは保存データ(サーバ)から来るので、http(s) だけをリンクにする(ほかは書名だけ出す)。
export const safeRefLink = (link) => (typeof link === 'string' && /^https?:\/\//i.test(link) ? link : null);
// コメント用の短い日時(例 12/27 14:20)。
const fmtDateTime = (ms) => new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
}).format(new Date(ms));

// 内容に合わせて高さを変える(全文が見える入力欄)。
const fit = (el) => { el.style.height = 'auto'; el.style.height = `${el.scrollHeight + 2}px`; };

export function createProgress({
  loadEntries,
  board: boardApi = null, // { load, calendarDays, addNote, reply, edit, remove }(store.js)
  viewer = () => null, // 進捗を読んだアカウントの ID(progressstore.js の canRemoveComment)
  loadProgressData = async () => loadProgress(),
  saveProgressData = async (obj) => saveProgress(obj),
  loadRoadmapData = async () => loadRoadmap(),
  onEditRoadmap = () => {},
} = {}) {
  let reflections = [];   // 全練習の反省を平坦化
  let locked = new Set(); // 自分では消せない反省の ID(削除を出さない)
  let known = new Set();  // 読み込んだ時点のコメント(これに無いものは、この画面で足した自分のコメント)
  let progress = {};      // sailviz.progress
  let roadmapData = {};   // sailviz.roadmap(読み取り専用)
  let board = null;       // アプリとこの画面で書いた目標・反省(共有ログインなどでは null)
  let calendar = [];
  let old = summarize([], {});
  let days = [];          // buildDays の結果(絞る前)
  let entries = new Map(); // 項目の key → { entry, isGoal }

  let selected = null;    // 'all' | 名簿の fullName。null = まだ決めていない
  let kind = '';
  let current = null;     // 見ている日(day.key)
  let roadmapOpen = false;
  let open = null;        // 開いている入力 { key, mode: 'comment' | 'edit' | 'recomment', text, kinds, c(直すコメント) }
  let form = null;        // 書きかけの反省 { date, text, kinds }
  let busy = false;
  let holdUntil = 0;      // 目標を押して動いている間は、スクロールで選択を変えない
  let wired = false;
  let token = 0;

  const today = () => jstYmd(Date.now());
  const me = () => (board ? memberList().find((m) => m.id === String(board.me)) ?? null : null);
  const status = (text) => { const el = $('progress-save-status'); if (el) el.textContent = text; };
  const savedCommentName = () => { try { return globalThis.localStorage?.getItem(COMMENT_NAME_KEY) ?? null; } catch { return null; } };

  // ---- 読み込み ----

  // 全エントリの反省を平坦化。id で重複排除(先勝ち)＝保存済みと現在の未保存 state を両方渡しても二重にしない。
  function allReflections(list) {
    const seen = new Set();
    return list.flatMap((e) => e.project?.reflections || []).filter((r) => {
      if (r.id == null) return true;
      if (seen.has(r.id)) return false;
      seen.add(r.id);
      return true;
    });
  }

  async function readProgress() {
    progress = (await loadProgressData()) || {};
    known = new Set(Object.entries(progress).flatMap(([id, e]) => Object.entries(e?.comments || {})
      .flatMap(([f, list]) => (Array.isArray(list) ? list.map((c) => commentKey(id, f, c)) : []))));
  }

  async function render() {
    const mine = ++token;
    if (!wired) wire();
    if (!days.length) $('progress-right').innerHTML = '<p class="pg-none"><span class="pq-spinner"></span> 読み込み中…</p>';
    let warning = '';
    const [, roadmap, loaded, app, cal] = await Promise.all([
      readProgress(), loadRoadmapData(), loadEntries(),
      boardApi ? boardApi.load().catch((e) => { console.error(e); warning = 'アプリの目標と反省を読み込めませんでした。開き直してください'; return null; }) : null,
      boardApi ? boardApi.calendarDays().catch(() => []) : [],
    ]);
    if (mine !== token) return;
    roadmapData = roadmap || {};
    reflections = allReflections(loaded);
    locked = new Set(loaded.flatMap((e) => e.locked || []).map(String));
    board = app;
    calendar = cal;
    // はじめは自分のタブ。名簿から消えた人を選んでいたら選び直す。
    if (selected !== 'all' && !memberList().some((m) => m.fullName === selected)) selected = me()?.fullName ?? 'all';
    rebuild();
    draw();
    status(warning);
  }

  function rebuild() {
    old = summarize(reflections, progress);
    days = buildDays({ board, old, roster: memberList() });
  }

  // ---- 表示 ----

  const visible = () => filterDays(days, { member: selected === 'all' ? null : selected, kind });
  const chip = (attr, value, label, on) =>
    `<button type="button" class="pg-chip" ${attr}="${esc(value)}" aria-pressed="${on}">${esc(label)}</button>`;
  const iconBtn = (act, key, name, label, on, c) =>
    `<button type="button" class="pg-ic" data-act="${act}" data-key="${esc(key)}"${c === undefined ? '' : ` data-c="${esc(c)}"`} title="${label}" aria-label="${label}"${on === undefined ? '' : ` aria-expanded="${on}"`}>${icon(name)}</button>`;
  const isOpen = (key, mode, c) => open?.key === key && open.mode === mode && open.c === c;
  const kindChips = (attr, kinds) => `<div class="pg-kinds" role="group" aria-label="種類（いくつでも）">${
    KINDS.slice(1).map((k) => chip(attr, k.key, k.label, kinds.includes(k.key))).join('')}</div>`;

  const kindTags = (kinds) => kinds.map((k) => `<span class="pg-tag">${esc(kindLabel(k))}</span>`).join('');

  // 項目の右のボタン。以前の分の本文はだれでも直せる(元の文は残る)。消せるのは書いた本人。
  function toolsHtml(e, isGoal) {
    const canEdit = e.src === 'old' || e.canEdit;
    const canDelete = e.src === 'old' ? !locked.has(String(e.reflId)) : !isGoal && e.canDelete;
    return `<span class="pg-tools">${e.shared ? iconBtn('comment', e.key, 'message-square', 'コメントする', isOpen(e.key, 'comment')) : ''}${
      canEdit ? iconBtn('edit', e.key, 'edit-2', '編集', isOpen(e.key, 'edit')) : ''}${
      canDelete ? iconBtn('delete', e.key, 'trash-2', '削除') : ''}</span>`;
  }

  // 本文。編集中は入力欄。
  function textHtml(e, tag) {
    if (!isOpen(e.key, 'edit')) return `<${tag} class="pg-text">${esc(e.text)}</${tag}>`;
    return `<div class="pg-form"><textarea class="pg-input" rows="1" aria-label="本文"${e.src === 'app' ? ` maxlength="${TEXT_MAX}"` : ''}>${esc(open.text)}</textarea>`
      + `${e.kinds ? kindChips('data-editkind', open.kinds) : ''}`
      + '<button type="button" class="pg-go" data-act="submit">保存</button><button type="button" class="pg-link" data-act="cancel">やめる</button></div>';
  }

  function refsHtml(c) {
    // 出典: 新形式は refs 配列(複数可)、旧形式は単一 link/title。
    const refs = c.refs || (c.link || c.title ? [{ link: c.link || null, title: c.title }] : []);
    if (!refs.length) return '';
    return `（出典: ${refs.map((r) => (safeRefLink(r.link)
      ? `<a href="${esc(r.link)}" target="_blank" rel="noopener">${esc(r.title || '参考')}</a>` : esc(r.title || '参考'))).join('、')}）`;
  }

  // 目標・反省のすぐ下のコメント。以前の AI コメントは閉じておく。
  function commentsHtml(e) {
    const row = (c) => {
      const can = e.src === 'app' ? c.canDelete : canRemoveComment(c, viewer(), !known.has(commentKey(e.reflId, e.field, c)));
      const name = c.ai ? 'AI' : e.src === 'app' ? c.name : c.author ? memberLabel(c.author) : '';
      // 直せるのは書いた本人だけ(以前の分は消せる人と同じ。共有ログインでは本人が分からないので出さない)。
      const canEdit = e.src === 'app' ? c.canEdit : can && !c.ai && viewer() !== '-';
      const id = String(e.src === 'app' ? c.id : c.idx);
      const editing = isOpen(e.key, 'recomment', id);
      return `<div class="pg-cm"><div class="pg-who">${name ? `<b>${esc(name)}</b>` : ''}${kindTags(c.kinds)}<span>${fmtDateTime(c.ts)}</span>${
        can || canEdit ? `<span class="pg-tools">${canEdit ? iconBtn('recomment', e.key, 'edit-2', 'コメントを編集', editing, id) : ''}${
          can ? iconBtn('uncomment', e.key, 'trash-2', 'コメントを削除', undefined, id) : ''}</span>` : ''
      }</div>${editing ? commentInputHtml('保存') : `<p class="pg-text">${esc(c.text)}${c.ai ? refsHtml(c) : ''}</p>`}</div>`;
    };
    const ai = e.comments.filter((c) => c.ai);
    return e.comments.filter((c) => !c.ai).map(row).join('')
      + (ai.length ? `<details class="pg-ai"><summary>以前のAIコメント ${ai.length}件</summary>${ai.map(row).join('')}</details>` : '')
      + (isOpen(e.key, 'comment') ? commentFormHtml(e) : '');
  }

  const commentInputHtml = (label, before = '') => `<div class="pg-form">${before}<textarea class="pg-input" rows="1" maxlength="${TEXT_MAX}" aria-label="コメント" placeholder="コメントを書く">${esc(open.text)}</textarea>`
    + `${kindChips('data-editkind', open.kinds)}<button type="button" class="pg-go" data-act="submit">${label}</button><button type="button" class="pg-link" data-act="cancel">やめる</button></div>`;

  // 以前の分へのコメントは名簿の名前で残る。ログインしている人が分からないとき(共有ログイン)だけ名前を選ぶ。
  function commentFormHtml(e) {
    const roster = memberList();
    const name = commentName(roster, savedCommentName());
    const select = e.src === 'old' && !me()
      ? `<select class="pg-name" aria-label="名前"><option value="">${roster.length ? '名前' : '名簿に名前がありません'}</option>${
        roster.map((m) => `<option value="${esc(m.fullName)}"${m.fullName === name ? ' selected' : ''}>${esc(m.displayName ?? m.fullName)}</option>`).join('')}</select>` : '';
    return commentInputHtml('送る', select);
  }

  function goalHtml(g, day, withName) {
    entries.set(g.key, { entry: g, isGoal: true });
    const comments = commentsHtml(g);
    const done = g.src === 'old'
      ? `<label class="pg-done"><input type="checkbox" data-done="${esc(g.reflId)}"${g.done ? ' checked' : ''} />達成</label>` : '';
    return `<div class="pg-band"><div class="pg-who"><span>${withName ? `${esc(day.member.label)}・` : ''}${dayLabel(day.date, today())} の目標</span>${
      g.shared ? '' : '<span>自分だけに見えます</span>'}${done}${toolsHtml(g, true)}</div>${textHtml(g, 'h3')}</div>${
      comments ? `<div class="pg-bandc">${comments}</div>` : ''}`;
  }

  function itemHtml(i) {
    entries.set(i.key, { entry: i, isGoal: false });
    return `<div class="pg-ref"><div class="pg-who"><b>${esc(i.author)}</b>${i.tag ? `<span class="pg-tag old">${i.tag}</span>` : ''}${
      kindTags(i.kinds)}${
      Number.isFinite(i.speed) ? `<span>風速 ${i.speed.toFixed(1)}m/s</span>` : ''}${i.shared ? '' : '<span>自分だけに見えます</span>'}${toolsHtml(i, false)}</div>${
      textHtml(i, 'p')}${commentsHtml(i)}</div>`;
  }

  // 種類で絞っている間は、目標へのコメントのうち当てはまるものだけが残っている(filterDays)。1 つも無い目標は、文だけを出す。
  function dayHtml(day, withName) {
    const name = withName ? `${esc(day.member.label)}・` : '';
    const head = !day.goals.some((g) => !kind || g.comments.length)
      ? `<div class="pg-band no"><div class="pg-who"><span>${name}${dayLabel(day.date, today())}</span></div>${
        day.goals.map((g) => `<h3 class="pg-text">${esc(g.text)}</h3>`).join('')}</div>`
      : day.goals.map((g) => goalHtml(g, day, withName)).join('');
    return `<article class="pg-day" data-day="${esc(day.key)}">${head}${
      day.items.map(itemHtml).join('') || (kind ? '' : '<p class="pg-none">反省はまだありません</p>')}</article>`;
  }

  // 自分のタブだけ。点線の真ん中のボタンで開く。
  function noteFormHtml() {
    const self = me();
    if (!self || selected !== self.fullName) return '';
    if (!form) return `<div class="pg-line"><button type="button" data-act="note">${icon('plus')} 反省を追加</button></div>`;
    const { dates } = noteDates({ calendar, days: days.filter((d) => d.member.key === self.fullName), today: today(), current: null });
    return `<div class="pg-new pg-form"><label for="progress-note-date">練習日</label><select id="progress-note-date">${
      dates.map((d) => `<option value="${d}"${d === form.date ? ' selected' : ''}>${dayLabel(d, today())}</option>`).join('')}</select>`
      + `<label for="progress-note-text">反省</label><textarea id="progress-note-text" class="pg-input" rows="2" maxlength="${TEXT_MAX}" placeholder="次に生かすこと">${esc(form.text)}</textarea>`
      + `<span class="pg-label">種類（いくつでも）</span>${kindChips('data-notekind', form.kinds)}`
      + '<button type="button" class="pg-go" data-act="save-note">保存</button><button type="button" class="pg-link" data-act="cancel-note">やめる</button> <small>部員全員に見えます</small></div>';
  }

  // 大目標と現在地(読み取り専用)。編集は「目標ロードマップの変更」画面で。
  // 特定の部員 = 小目標の内訳も出す。全て = 段階を持つ部員だけを名前付きで縦に並べる。
  function roadmapHtml() {
    const breakdown = (ms) => ms.filter((m) => (m.children || []).length).map((m) =>
      `<div class="pq-rm-stage"><div class="pq-rm-stage-title">${esc(m.title)}</div><ul class="pq-rm-childlist">${m.children.map((c) =>
        `<li class="pq-rm-child${c.done ? ' pq-rm-child-done' : ''}">${icon(c.done ? 'check-square' : 'square')} ${esc(c.title)}</li>`).join('')}</ul></div>`).join('');
    const one = (name, withName) => {
      const e = roadmapData[name] || {};
      const ms = e.milestones || [];
      const goal = e.goal ? `<span class="pq-rm-goal">${icon('target')} ${esc(e.goal)}</span>` : '';
      return `<div class="pq-rm-member">${withName || goal ? `<div class="pq-rm-name">${withName ? esc(memberLabel(name)) : ''}${goal}</div>` : ''}${
        ms.length ? stepperHtml(ms) : '<p class="pg-none">ロードマップはまだありません</p>'}${withName ? '' : breakdown(ms)}</div>`;
    };
    const names = selected === 'all' ? memberList().map((m) => m.fullName).filter((n) => (roadmapData[n]?.milestones || []).length) : [];
    const body = selected !== 'all' ? one(selected, false)
      : names.map((n) => one(n, true)).join('') || '<p class="pg-none">ロードマップはまだありません</p>';
    return `<div class="pg-day pq-roadmap">${body}<button type="button" class="pq-roadmap-edit-btn" data-act="edit-roadmap">${icon('target')} 目標ロードマップを変更</button></div>`;
  }

  function goalsHtml(list) {
    const t = today();
    const next = list.map((d) => d.date).filter((d) => d > t).sort()[0];
    return list.flatMap((d) => d.goals.map((g) =>
      `<button type="button" class="pg-goal" data-goal="${esc(d.key)}"><small><span>${dayLabel(d.date, t)}</span>${
        d.date === next ? '<span>次の練習</span>' : ''}${selected === 'all' ? `<span>${esc(d.member.label)}</span>` : ''}</small><strong>${esc(g.text)}</strong></button>`))
      .join('') || '<p class="pg-none">目標はまだありません</p>';
  }

  function draw() {
    const all = selected === 'all';
    const list = visible();
    entries = new Map();
    if (!days.some((d) => d.key === current)) current = null;
    $('progress-nav').innerHTML = [{ key: 'all', label: '全て' }, ...memberList().map((m) => ({ key: m.fullName, label: m.displayName ?? m.fullName }))]
      .map((it) => chip('data-member', it.key, it.label, it.key === selected)).join('');
    $('progress-kinds').innerHTML = KINDS.map((k) => chip('data-kind', k.key, k.label, k.key === kind)).join('');
    $('progress-kinds').hidden = roadmapOpen;
    $('progress-roadmap').setAttribute('aria-pressed', String(roadmapOpen));
    // 左の目標は種類で減らさない(押すと「すべて」に戻ってその日へ動く)。
    $('progress-goals').innerHTML = goalsHtml(filterDays(days, { member: all ? null : selected }));
    $('progress-right').innerHTML = roadmapOpen ? roadmapHtml()
      : noteFormHtml() + (list.map((d) => dayHtml(d, all)).join('')
        || `<p class="pg-none">${kind ? 'この種類の反省はまだありません' : '目標と反省はまだありません'}</p>`);
    drawTrash();
    $('progress-right').querySelectorAll('.pg-input').forEach(fit);
    current ??= list[0]?.key ?? null;
    markCurrent();
    syncButtons();
  }

  // 削除した以前の項目の一覧(復元できる)。
  function drawTrash() {
    const items = old.trash.filter((t) => selected === 'all' || t.name === selected);
    const wasOpen = $('progress-trash').querySelector('details')?.open;
    $('progress-trash').innerHTML = !items.length ? '' : `<details${wasOpen ? ' open' : ''}><summary>${icon('trash-2')} ゴミ箱 ${items.length}件</summary><ul>${items.map((t) =>
      `<li><span class="pg-tag old">${FIELD_LABEL[t.field] || ''}</span><span>${dayLabel(jstYmd(t.dateMs), today())}</span>${
        selected === 'all' ? `<span>${esc(memberLabel(t.name))}</span>` : ''}<span class="pg-trash-text">${esc(t.text)}</span>`
      + `<button type="button" class="pg-link" data-act="restore" data-refl="${esc(t.reflId)}" data-field="${t.field}">復元</button></li>`).join('')}</ul></details>`;
  }

  function markCurrent() {
    $('progress-goals').querySelectorAll('[data-goal]').forEach((b) => b.setAttribute('aria-current', String(b.dataset.goal === current)));
  }

  // 空のとき・送っている間は押せない。
  function syncButtons() {
    const set = (act, off) => { const b = $('progress-right').querySelector(`[data-act="${act}"]`); if (b) b.disabled = busy || off; };
    set('submit', !open?.text.trim() && !(open?.mode === 'edit' && entries.get(open.key)?.entry.src === 'old')); // 以前の分は、空で保存すると元の文に戻る
    set('save-note', !form?.text.trim());
  }

  const dayEl = (key) => [...$('progress-right').querySelectorAll('[data-day]')].find((el) => el.dataset.day === key);
  function goTo(key) {
    if (roadmapOpen || !dayEl(key)) { roadmapOpen = false; if (!visible().some((d) => d.key === key)) kind = ''; draw(); }
    current = key;
    markCurrent();
    holdUntil = Date.now() + 700;
    const still = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    $('progress-right').scrollTo({ top: dayEl(key)?.offsetTop ?? 0, behavior: still ? 'auto' : 'smooth' });
  }
  const focusInput = (id) => {
    const el = id ? $(id) : $('progress-right').querySelector('.pg-form:not(.pg-new) .pg-input');
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  };

  // ---- 保存 ----

  // 失敗したら理由を出し、書いた文は入力欄に残す。
  async function save(fn, after) {
    if (busy) return;
    busy = true;
    syncButtons();
    status('');
    try {
      await fn();
      after?.();
    } catch (e) {
      console.error('練習進捗の保存に失敗', e);
      status(`保存できませんでした（${e instanceof TypeError ? '通信できません。もう一度お試しください' : e?.message || e}）`);
    } finally {
      busy = false;
      syncButtons();
    }
  }
  // アプリと同じ所へ書き、読み直す。書けたあとの読み直しだけ失敗したときは、送り直させない。
  const saveApp = (fn, after) => save(async () => {
    await fn();
    try { board = (await boardApi.load()) ?? board; } catch (e) { console.error(e); status('保存しました。画面を開き直すと表示されます'); }
  }, () => { after?.(); rebuild(); draw(); });
  // 以前の分(進捗オーバーレイ)。断られたら、サーバの内容を読み直す(手元の内容のままだと以後の保存も断られ続けるため)。
  const saveOld = (next, after) => save(async () => {
    try { await saveProgressData(next); } catch (e) {
      await readProgress().catch(() => {});
      rebuild();
      draw();
      throw e;
    }
    progress = next;
  }, () => { after?.(); rebuild(); draw(); });

  function submit() {
    const target = open && entries.get(open.key);
    if (!target) return;
    const e = target.entry;
    const { mode, kinds } = open;
    const text = open.text.trim();
    const close = () => { open = null; };
    if (mode === 'edit') {
      if (e.src === 'app') saveApp(() => boardApi.edit(e.id, { text, attributes: kinds }), close);
      else {
        const next = text === e.text ? progress : setTextOverride(progress, e.reflId, e.field, text);
        saveOld(e.kinds ? setKinds(next, e.reflId, e.field, kinds) : next, close);
      }
    } else if (mode === 'recomment') {
      if (e.src === 'app') saveApp(() => boardApi.edit(open.c, { text, attributes: kinds }), close);
      else saveOld(updateComment(progress, e.reflId, e.field, Number(open.c), { text, kinds }), close);
    } else if (e.src === 'app') {
      saveApp(() => boardApi.reply(target.isGoal ? 'goal' : 'comment', e.id, { text, attributes: kinds }), close);
    } else {
      const sel = $('progress-right').querySelector('.pg-name');
      const author = me()?.fullName ?? sel?.value ?? '';
      if (!author) { sel?.classList.add('missing'); sel?.focus(); return; }
      if (sel) try { globalThis.localStorage?.setItem(COMMENT_NAME_KEY, author); } catch { /* noop */ }
      saveOld(addComment(progress, e.reflId, e.field, text, Date.now(), { author, ...(kinds.length ? { kinds } : {}) }), close);
    }
  }

  function remove(key) {
    const { entry: e } = entries.get(key);
    if (e.src === 'app') {
      if (globalThis.confirm(`この${e.tag || '反省'}を削除しますか？元に戻せません。`)) saveApp(() => boardApi.remove(e.id));
    } else if (globalThis.confirm(`この${FIELD_LABEL[e.field]}を削除しますか？（ゴミ箱から復元できます）`)) {
      saveOld(setCardDeleted(progress, e.reflId, e.field, true));
    }
  }

  function removeCommentOf(key, id) {
    const { entry: e } = entries.get(key);
    if (!globalThis.confirm('このコメントを削除しますか？元に戻せません。')) return;
    if (e.src === 'app') saveApp(() => boardApi.remove(id));
    else saveOld(removeComment(progress, e.reflId, e.field, Number(id)));
  }

  function saveNote() {
    const { date, kinds } = form;
    const text = form.text.trim();
    if (!text) return;
    let key = null;
    saveApp(() => boardApi.addNote({ text, attributes: kinds, practiceDate: date }), () => {
      form = null;
      kind = '';
      key = `${date}|${selected}`;
    }).then(() => { if (key && dayEl(key)) goTo(key); });
  }

  // ---- 操作 ----

  const toggle = (list, k) => (list.includes(k) ? list.filter((x) => x !== k) : [...list, k]);
  const ACTIONS = {
    comment: (b) => { open = isOpen(b.dataset.key, 'comment') ? null : { key: b.dataset.key, mode: 'comment', text: '', kinds: [] }; draw(); focusInput(); },
    edit: (b) => {
      const { entry: e } = entries.get(b.dataset.key);
      open = isOpen(e.key, 'edit') ? null : { key: e.key, mode: 'edit', text: e.text, kinds: e.kinds ?? [] };
      draw();
      focusInput();
    },
    recomment: (b) => {
      const { key, c: id } = b.dataset;
      const { entry: e } = entries.get(key);
      const c = e.comments.find((x) => String(e.src === 'app' ? x.id : x.idx) === id);
      open = isOpen(key, 'recomment', id) ? null : { key, mode: 'recomment', c: id, text: c.text, kinds: c.kinds };
      draw();
      focusInput();
    },
    delete: (b) => remove(b.dataset.key),
    uncomment: (b) => removeCommentOf(b.dataset.key, b.dataset.c),
    submit,
    cancel: () => { open = null; draw(); },
    note: () => {
      const cur = days.find((d) => d.key === current);
      const own = days.filter((d) => d.member.key === selected);
      form = { date: noteDates({ calendar, days: own, today: today(), current: cur?.date }).initial, text: '', kinds: [] };
      draw();
      $('progress-right').scrollTop = 0;
      focusInput('progress-note-text');
    },
    'save-note': saveNote,
    'cancel-note': () => { form = null; draw(); },
    restore: (b) => saveOld(setCardDeleted(progress, b.dataset.refl, b.dataset.field, false)),
    'edit-roadmap': () => onEditRoadmap(selected === 'all' ? null : selected),
  };

  function wire() {
    wired = true;
    const right = $('progress-right');
    $('progress-screen').addEventListener('click', (ev) => {
      const b = ev.target.closest('button');
      if (!b || busy) return;
      const d = b.dataset;
      if (d.member !== undefined) {
        if (d.member === selected) return;
        selected = d.member; kind = ''; open = null; current = null;
        draw();
        right.scrollTop = 0;
      } else if (d.kind !== undefined) {
        kind = d.kind; open = null; current = null;
        draw();
        right.scrollTop = 0;
      } else if (d.goal !== undefined) goTo(d.goal);
      else if (d.notekind || d.editkind) {
        const target = d.notekind ? form : open;
        target.kinds = toggle(target.kinds, d.notekind || d.editkind);
        b.setAttribute('aria-pressed', String(target.kinds.includes(d.notekind || d.editkind)));
      } else if (b.id === 'progress-roadmap') {
        roadmapOpen = !roadmapOpen;
        draw();
        right.scrollTop = 0;
      } else ACTIONS[d.act]?.(b);
    });
    right.addEventListener('input', (ev) => {
      const t = ev.target;
      if (t.id === 'progress-note-date') form.date = t.value;
      if (!t.classList.contains('pg-input')) return;
      if (t.id === 'progress-note-text') form.text = t.value; else open.text = t.value;
      fit(t);
      syncButtons();
    });
    right.addEventListener('change', (ev) => {
      if (ev.target.dataset.done) saveOld(setGoalDone(progress, ev.target.dataset.done, ev.target.checked));
    });
    // 右を動かすと、左の目標もその日のものが選ばれる。
    right.addEventListener('scroll', () => {
      if (Date.now() < holdUntil || roadmapOpen) return;
      const at = right.scrollTop + 60;
      const el = [...right.querySelectorAll('[data-day]')].filter((x) => x.offsetTop <= at).at(-1);
      if (!el || el.dataset.day === current) return;
      current = el.dataset.day;
      markCurrent();
      $('progress-goals').querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }, { passive: true });
    globalThis.addEventListener?.('resize', () => right.querySelectorAll('.pg-input').forEach(fit));
  }

  return { render };
}

// 課題の3段階進捗(未着手0/取組中1/解決2)と目標達成フラグを localStorage に持つ軽量オーバーレイ。
// キー = 反省id。反省(真実源)とは別ストアにし、進捗トグルで練習ファイルを書き戻さずに済ませる。
// 集計(summarize)は反省配列 × オーバーレイ から画面用データを作る純関数。
import { classifyWindBand } from './windband.js';
export const STORAGE_KEY = 'sailviz.progress';

export function loadProgress(storage = globalThis.localStorage) {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (!raw) return {};
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

export function saveProgress(obj, storage = globalThis.localStorage) {
  storage?.setItem(STORAGE_KEY, JSON.stringify(obj));
  return obj;
}

// 既存エントリを {issueStage:0, goalDone:false} で補完して不変更新する。
function updateEntry(obj, reflId, patch) {
  const prev = obj[reflId] || { issueStage: 0, goalDone: false };
  return { ...obj, [reflId]: { issueStage: 0, goalDone: false, ...prev, ...patch } };
}

export function setIssueStage(obj, reflId, stage) {
  return updateEntry(obj, reflId, { issueStage: stage });
}

export function setGoalDone(obj, reflId, done) {
  return updateEntry(obj, reflId, { goalDone: done });
}

// コメントの名前の初期値。前に選んだ名前(saved)が今の名簿(roster の fullName)にあればそれ、無ければ ''(選ばせる)。
export function commentName(roster, saved) {
  return saved && (roster || []).some((m) => m.fullName === saved) ? saved : '';
}

// コメントは項目(reflId)×フィールド別に {text, ts, author} の配列で持つ。真実源は書き換えない。
// author は名簿の名前(議事録の取込と同じ fullName。サーバが名簿外を断る)。AI コメントは meta に ai を持ち、author は無い。
// field ∈ {goal,issue,discovery}。ts は投稿時刻(ms)。
export function addComment(obj, reflId, field, text, ts, meta = {}) {
  const t = String(text).trim();
  if (t === '') return obj;
  const prev = obj[reflId] || { issueStage: 0, goalDone: false };
  const comments = { ...(prev.comments || {}) };
  comments[field] = [...(comments[field] || []), { text: t, ts, ...meta }];
  return { ...obj, [reflId]: { issueStage: 0, goalDone: false, ...prev, comments } };
}

// 同じ reflId×field×url の AIコメントが既にあるか(一括生成の重複挿入防止)。
export function hasAiComment(obj, reflId, field, url) {
  if (url == null) return false;
  const list = obj?.[reflId]?.comments?.[field] || [];
  return list.some((c) => c.ai && c.url === url);
}

// そのコメントを消せるか(サーバの compatAccess.js protectProgress と同じ規則)。viewer が null(判定しないサーバ)なら従来どおり。
// 印(byUserId・authorUserId)はサーバが付けるので、この画面で足したばかりのもの(added)は自分のものとして扱う。
export const commentKey = (reflId, field, c) => JSON.stringify([reflId, field, c.ts, c.text]);
export function canRemoveComment(c, viewer, added = false) {
  return viewer == null || added || (viewer !== '-' && (c.byUserId === viewer || c.authorUserId === viewer));
}

// コメントの本文と種類(kinds)を直す。空にした種類も送る(サーバは kinds が無ければ変えない)。
export function updateComment(obj, reflId, field, idx, { text, kinds }) {
  const list = obj[reflId]?.comments?.[field];
  const t = String(text).trim();
  if (!list?.[idx] || t === '') return obj;
  const next = list.map((c, i) => (i === idx ? { ...c, text: t, kinds } : c));
  return { ...obj, [reflId]: { ...obj[reflId], comments: { ...obj[reflId].comments, [field]: next } } };
}

export function removeComment(obj, reflId, field, idx) {
  const prev = obj[reflId];
  if (!prev?.comments?.[field]) return obj;
  const list = prev.comments[field].filter((_, i) => i !== idx);
  const comments = { ...prev.comments };
  if (list.length) comments[field] = list;
  else delete comments[field];
  const entry = { ...prev };
  if (Object.keys(comments).length) entry.comments = comments;
  else delete entry.comments;
  return { ...obj, [reflId]: entry };
}

// 反省テキストのオーバーレイ上書き。field ∈ {goal,issue,discovery}。
// 空文字/空白のみは上書き削除(元の反省テキストに戻す)。真実源は書き換えない。
export function setTextOverride(obj, reflId, field, text) {
  const prev = obj[reflId] || { issueStage: 0, goalDone: false };
  const text0 = { ...(prev.text || {}) };
  if (String(text).trim() === '') delete text0[field];
  else text0[field] = text;
  const entry = { issueStage: 0, goalDone: false, ...prev };
  if (Object.keys(text0).length) entry.text = text0;
  else delete entry.text;
  return { ...obj, [reflId]: entry };
}

// 以前の課題・発見に付けた種類(クローズなど)。field ∈ {issue,discovery}。空なら消す。
export function setKinds(obj, reflId, field, kinds) {
  const { kinds: prev, ...entry } = { issueStage: 0, goalDone: false, ...obj[reflId] };
  const { [field]: _old, ...rest } = prev || {};
  const next = kinds.length ? { ...rest, [field]: kinds } : rest;
  return { ...obj, [reflId]: Object.keys(next).length ? { ...entry, kinds: next } : entry };
}

// カードの削除フラグ(ゴミ箱)。field ∈ {goal,issue,discovery}。真実源は書き換えず、
// オーバーレイ上で非表示にする。deleted=false で復元(フラグを外し、空なら deleted 自体を消す)。
export function setCardDeleted(obj, reflId, field, deleted) {
  const prev = obj[reflId] || { issueStage: 0, goalDone: false };
  const del = { ...(prev.deleted || {}) };
  if (deleted) del[field] = true;
  else delete del[field];
  const entry = { issueStage: 0, goalDone: false, ...prev };
  if (Object.keys(del).length) entry.deleted = del;
  else delete entry.deleted;
  return { ...obj, [reflId]: entry };
}

// 反省の練習日時(ms)。practice.startMs → createdAt の順。
function reflDateMs(r) {
  return r.practice?.startMs ?? r.createdAt ?? 0;
}

export function summarize(reflections, progress) {
  const byMember = {};
  const trash = []; // 削除フラグ済みカード(ゴミ箱表示用) {name, field, reflId, text, dateMs, speed?}
  const ensure = (name) => (byMember[name] ||= { goals: [], issues: [], discoveriesByBin: {} });
  // 練習日昇順で走査(累計シリーズの単調性のため)。
  const sorted = [...reflections].sort((a, b) => reflDateMs(a) - reflDateMs(b));
  const series = { all: [] };       // 解決日の累計
  const addedSeries = { all: [] };  // 課題追加日の累計
  const firstDateMs = {};           // scope ごとの最初の反省日(x軸左端)
  let allCum = 0;
  let allAdded = 0;
  const memberCum = {};
  const memberAdded = {};
  for (const r of sorted) {
    const name = r.people?.[0];
    if (!name) continue;
    const bucket = ensure(name);
    const dateMs = reflDateMs(r);
    // 最初の反省日(課題有無に依らない)。sorted は昇順なので初出が最古。
    if (firstDateMs.all == null) firstDateMs.all = dateMs;
    if (firstDateMs[name] == null) firstDateMs[name] = dateMs;
    const st = progress[r.id] || {};
    const notes = r.notes || {};
    const ov = st.text || {};
    const cm = st.comments || {};
    const del = st.deleted || {}; // 削除フラグ済みは表示・集計から除外し trash に回す。
    // 表示テキストはオーバーレイ優先。ただし元反省に存在する項目のみ対象(新規追加はしない)。
    if (notes.goal) {
      if (del.goal) trash.push({ name, field: 'goal', reflId: r.id, text: ov.goal ?? notes.goal, dateMs });
      else bucket.goals.push({ reflId: r.id, text: ov.goal ?? notes.goal, dateMs, done: !!st.goalDone, comments: cm.goal || [] });
    }
    if (notes.issue && !del.issue) bucket.issues.push({ reflId: r.id, text: ov.issue ?? notes.issue, dateMs, stage: st.issueStage ?? 0, speed: r.wind?.speed ?? null, kinds: st.kinds?.issue || [], comments: cm.issue || [] });
    else if (notes.issue && del.issue) trash.push({ name, field: 'issue', reflId: r.id, text: ov.issue ?? notes.issue, dateMs });
    if (notes.discovery) {
      const speed = r.wind?.speed ?? null;
      const dtext = ov.discovery ?? notes.discovery;
      if (del.discovery) trash.push({ name, field: 'discovery', reflId: r.id, text: dtext, dateMs, speed });
      else {
        const bk = classifyWindBand(dtext, speed);
        (bucket.discoveriesByBin[bk] ||= []).push({ reflId: r.id, text: dtext, dateMs, speed, kinds: st.kinds?.discovery || [], comments: cm.discovery || [] });
      }
    }
    // 課題追加を累計(ステージ無関係)。課題を持つ反省のみ対象。削除済みは数えない。
    if (notes.issue && !del.issue) {
      allAdded += 1;
      memberAdded[name] = (memberAdded[name] || 0) + 1;
      addedSeries.all.push({ dateMs, value: allAdded });
      (addedSeries[name] ||= []).push({ dateMs, value: memberAdded[name] });
    }
    // 解決(stage=2)到達を累計。課題を持つ反省のみ対象。削除済みは数えない。
    if (notes.issue && !del.issue && (st.issueStage ?? 0) === 2) {
      allCum += 1;
      memberCum[name] = (memberCum[name] || 0) + 1;
      series.all.push({ dateMs, value: allCum });
      (series[name] ||= []).push({ dateMs, value: memberCum[name] });
    }
  }
  return { byMember, trash, resolutionSeries: series, issueAddedSeries: addedSeries, firstDateMs };
}

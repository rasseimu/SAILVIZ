import { parseCsv } from './csv.js';
import { detectType } from './detect.js';
import { prepareTrackPoints } from './gps.js';
import { parseTags } from './tags.js';
import { computeBounds, fitTransform, unproject, project } from './projection.js';
import { pan, zoomAt, screenToWorld, worldToScreen } from './viewport.js';
import { globalRange, remapEventsToAxis } from './timeaxis.js';
import { positionOnTracksAt } from './interpolate.js';
import { parseMp4TimesFromFile, embeddedStartMs } from './videometa.js';
import { scanFolderVideos, findPracticeDayFolders, planFolderImport, fileSignature } from './folderimport.js';
import { videoKey, normalizeVideoEntry, mergeUnknownRemote, nextVideoSeq, mergeVideos, canDeleteUploaded, deleteSucceeded, withoutDeleted } from './videolink.js';
import { placeVideoIcon, chooserCandidates, candidateLabel, videoSpan, dayTrackEntries } from './videoplace.js';
import {
  videoRootSupported, loadVideoRoot, chooseVideoRoot, queryVideoRootPermission, requestVideoRootPermission,
  videoRootButtonState,
} from './videoroot.js';
import { drawScene } from './renderer.js';
import { planBasemap, stitchBasemap } from './basemap.js';
import { createPlayback } from './playback.js';
import { createTimeline } from './timeline.js';
import { createWindStrip } from './windstripview.js';
import { windDirAt, circMedianDeg } from './windaxis.js';
import { applyWindAxisOverrides, pushOverride } from './windaxisoverride.js';
import { minuteWinnersDetailed } from './vmgminute.js';
import { assessComparison, formatConfidenceLabel, windAxisReasonRows } from './analysisconfidence.js';
import { nextRotation, rotatedFitBox } from './videoview.js';
import { memberList, filterMembers, setMemberRoster } from './members.js';
import { loadMemberRoster } from './memberroster.js';
import { parseMinutes, matchMember, parseMinutesDate } from './minutes.js';
import { jstWallToMs, msToJstWall, jstYmd } from './time.js';
import { DIR_NAMES, fetchWind } from './wind.js';
import { fetchWindFromCsv } from './windCsv.js';
import {
  createReflection, loadReflections, saveReflections, windLabel, formatVideoPos,
  previousRig, RIG_FIELDS, NOTE_FIELDS,
} from './reflections.js';
import { serializeProject, deserializeProject } from './project.js';
import { uniqueProjectName } from './projectfs.js';
import { store } from './store.js';
import { resolveActiveOrg, getActiveOrgId } from './activeorg.js';
import { orgAvatar } from './orgavatar.js';
import { icon, SPRITE_URL, iconHref, setInlineSprite, inlineSpriteMarkup } from './icons.js';
import { pathFor, routeFromLocation } from './routes.js';
import {
  lockActiveOrg, apiListVideoComments, apiCreateVideoComment, apiUpdateVideoComment, apiDeleteVideoComment,
  apiVideoCommentsAvailable,
  apiListDayVideos, apiListDaySessions, apiGetSessionTrack, apiGetVideoStream, apiSetVideoTarget, apiDeleteVideo, apiSetLegacyVideoTarget,
} from './api.js';
import { createVideoComments } from './videocomments.js';
import { createStudyView } from './studyview.js';
import { practiceVideoMatch } from './videocommentsmodel.js';
import { earliestContentMs } from './summary.js';
import { saveDirHandle, loadDirHandle, ensurePermission } from './dirhandle.js';
import { createDashboard } from './dashboard.js';
import { createProgress } from './progress.js';
import { createRoadmap } from './roadmap.js';
import { summarizeNeonShare } from './vmg.js';
import { renderChart } from './chartview.js';
import {
  speedChartDatasets, SPEED_WINDOW_DEFAULT_MS, SPEED_WINDOW_MIN_MS, zoomWindowMs, followWindow, dataRangeFor,
  bucketMsForWindow, speedYMaxKt,
} from './speedchart.js';
import { pointOfSailBands, SAIL_BAND_FILL } from './sailbands.js';
import { maneuverSpeedRows, topByKind, dropImplausibleManeuvers, maneuverAxisMarks } from './maneuverspeed.js';
import { detectManeuverEvents, excludeManeuvers, addManeuverExclusion, removeManeuverExclusions } from './maneuverdetect.js';
import {
  refreshDaySummary, daySummaryAfterGpsLoad, daySummaryAfterPracticeLoad, runDaySummaryAction,
} from './daysummaryflow.js';
import { renderDaySummaryHtml } from './daysummaryview.js';
import { isDaySummaryShape } from './daysummaryschema.js';
import {
  teamGoalOf, setTeamGoal, latestPractice, recentPracticeHtml, memberGoalsHtml, guideHtml, appGuideHtml,
} from './homeview.js';

// トラック自動割当＆色変更メニューの共通パレット(識別しやすい12色)。
const PALETTE = [
  '#1c72b8', // 青
  '#e67e22', // 橙
  '#27ae60', // 緑
  '#8e44ad', // 紫
  '#c0392b', // 赤
  '#16a085', // 青緑
  '#d81b60', // ピンク
  '#795548', // 茶
  '#f39c12', // 黄土
  '#34495e', // 濃紺
  '#00acc1', // シアン
  '#689f38', // 黄緑
];

const state = {
  tracks: [],
  events: [],
  marks: [],
  videos: [],
  sessionTracks: [], // アプリで記録した艇の軌跡(読み取り専用。練習には保存しない)
  pins: [], // タイムライン上に自由に刺すピン(絶対時刻)。クリックでcrop開始を移動。
  reflections: loadReflections(),
  practiceDate: null,      // ページ(練習)の日時(絶対ms)。ダイアログで取得。保存対象。
  currentProjectId: null,  // 現在ロード/保存中の練習 ID。後付け紐付けで同じ練習に上書きする。
  currentProjectName: null, // その練習の名前(ファイル名)。表示用。
  mode: 'absolute',
  accuracyFilter: true,
  crop: { start: 0, end: 0 },
  transform: { scale: 1, cx: 0, cy: 0, w: 1, h: 1, proj: null },
  basemap: null,           // 背景地図 {image(dataURL), bounds, z, img(Image)}。初回CSV取込時に1回だけ取得。
  daySummary: null,        // 今日の練習サマリ(GPS読込時点のスナップショット)。保存対象。
  daySummarySaved: false,  // daySummary が保存済みの内容と同じか(未保存ならモーダルに保存案内を出す)。
};

const $ = (id) => document.getElementById(id);
const mapCanvas = $('map');
const mapCtx = mapCanvas.getContext('2d');
const statusEl = $('status');

function resizeCanvas() {
  for (const c of [mapCanvas, $('timeline'), $('windstrip')]) {
    const r = c.getBoundingClientRect();
    c.width = Math.max(1, Math.floor(r.width));
    c.height = Math.max(1, Math.floor(r.height));
  }
  state.transform.w = mapCanvas.width;
  state.transform.h = mapCanvas.height;
}

const playback = createPlayback({ onTick: () => draw() });
const timeline = createTimeline($('timeline'), {
  onCropChange: (c) => { state.crop = c; playback.setRange(c); draw(); },
  onScrub: (t) => {
    // 動画パネル表示中は動画がマスター。バーのスクラブで動画の再生位置を動かす(seekedでplayhead追従)。
    if (currentVideo) seekVideoToAxisTime(t);
    else playback.seek(t);
  },
  onVideoClick: (id) => { const x = displayVideos().find((d) => d.v.id === id); if (x) openVideoPanel(x.v); },
  onPinAdd: (axisT) => { state.pins.push(axisT + currentBase()); draw(); },
  onPinRemove: (idx) => { state.pins.splice(idx, 1); draw(); },
  onContextMenu: (info) => openTimelineMenu(info),
});

const windstrip = createWindStrip($('windstrip'));

// 風軸推定は重いので毎フレーム走らせない。可視トラックごとに一度だけ推定してキャッシュする。
// tracks/marks/可視状態が変わったとき recomputeWindAxis() で作り直す。
// キーは「トラックオブジェクト」。各艇のGPSファイルが同名(例 Location.csv)でidが重複しうるため、
// idをキーにすると別艇が1本に潰れる(風軸ストリップ/VMGが取り違える)。
let windSeriesByTrack = new Map(); // track -> [{tMs,windFromDeg}]（絶対時刻）
function recomputeWindAxis() {
  windSeriesByTrack = new Map();
  for (const tr of state.tracks) {
    if (!tr.visible) continue;
    try {
      windSeriesByTrack.set(tr, applyWindAxisOverrides(tr, {
        marks: state.marks, overrides: tr.windAxisOverrides,
      }));
    } catch {
      windSeriesByTrack.set(tr, []); // 推定失敗は空系列として扱い、落とさない
    }
  }
  recomputeSailBands();
  recomputeVmgWinners();
}

// クローズ/リーチング/ランニングの推定の帯(軸時刻)。速度の推移グラフと下バーの背景に使う。
// 風軸を求め直したときと、タック/ジャイブの除外を変えたとき(除外したタックは帯の風向に使わない)に作り直す。
let sailBands = [];
function recomputeSailBands() {
  try {
    sailBands = pointOfSailBands(state.tracks, { range: globalRange(state.tracks, state.mode), mode: state.mode, marks: state.marks });
  } catch {
    sailBands = [];
  }
}

// 30秒ごとVMG勝者(ネオンハイライト用)。vmgOn時のみ算出。風軸再計算後に呼ぶ。
// 艇間比較は assessComparison の比較区間(同じ走種・時刻の重なり・風軸・精度・最低比較時間・異常速度除外)
// の中だけで行う。比較区間がなければ勝者なし(データ不足を勝敗として見せない)。
let vmgOn = false; // VMG勝者ネオン表示。表示のみ・保存しない(windUpと同じ扱い)。
let vmgWinners = []; // [{boatId,color,lo,hi,pointOfSail,vmg}]（絶対epoch ms）
let vmgAssessment = null; // assessComparison の結果(信頼度・理由・比較区間)。計算失敗時 null
let vmgParticipation = null; // Map<track, {upwind, downwind}>(勝者が決まった断片への参加時間 ms)
// タック/ジャイブ前後3秒の減速(maneuverspeed.js の行)と、減速の小さいタック・ジャイブ各上位3本。風軸を求め直すたびに算出。
// 検出は maneuverdetect.js(風軸があれば舷の入れ替わりから。今日の練習サマリの回数と同じ)。
let maneuverRows = [];
let maneuverTop = { tack: [], gybe: [] };
let maneuverPins = []; // 地図のピン: maneuverRows に各上位3本の順位(rank)を付けたもの
function recomputeManeuvers(visible) {
  maneuverRows = [];
  for (const tr of visible) {
    try {
      // 下バー右クリックで誤検出として除外した区間のマニューバは、ピン・top3・回数から外す
      const events = excludeManeuvers(
        detectManeuverEvents(tr, windSeriesByTrack.get(tr), { marks: state.marks }), tr.maneuverExclusions);
      // 減速がほぼ 0 のタックは起こりえないので誤検出として外す(ピン・top3・回数とも)
      maneuverRows.push(...dropImplausibleManeuvers(maneuverSpeedRows(tr, events)));
    } catch { /* 検出失敗の艇は落とさず、マニューバなしとして扱う */ }
  }
  maneuverTop = { tack: topByKind(maneuverRows, 'tack'), gybe: topByKind(maneuverRows, 'gybe') };
  maneuverPins = maneuverRows.map((r) => {
    const i = maneuverTop[r.kind].indexOf(r);
    return i >= 0 ? { ...r, rank: i + 1 } : r;
  });
}
function recomputeVmgWinners() {
  const visible = state.tracks.filter((t) => t.visible);
  // マニューバは速度の推移グラフの横軸にも出すので VMG の ON/OFF に関わらず求める(地図のピンは VMG ON のときだけ)
  recomputeManeuvers(visible);
  if (!vmgOn) {
    vmgWinners = []; vmgAssessment = null; vmgParticipation = null;
    renderVmgLegend();
    return;
  }
  try {
    vmgAssessment = assessComparison(visible, windSeriesByTrack, {});
    const d = minuteWinnersDetailed(visible, windSeriesByTrack, {
      comparable: vmgAssessment.segments,
      validIntervalsByTrack: vmgAssessment.validIntervalsByTrack,
    });
    vmgWinners = vmgAssessment.level === 'unavailable' ? [] : d.winners;
    vmgParticipation = d.participation;
  } catch {
    vmgWinners = []; vmgAssessment = null; vmgParticipation = null;
  }
  renderVmgLegend();
}

// 減速の小さいタック・ジャイブ各上位3本(VMG 凡例の下段)。行を押すとその3秒前へシーク(data-seek は絶対 epoch ms)。
const MANEUVER_LABEL = { tack: 'タック', gybe: 'ジャイブ' };
function maneuverTopHtml() {
  const count = (kind) => maneuverRows.filter((r) => r.kind === kind).length;
  const help = 'GPS 座標の移動距離(前後±2秒)から求めた速度で、艇首(タック)・艇尾(ジャイブ)が推定風軸を横切った時刻の'
    + '前後3秒の「入りの速度 − 最低速度」が小さい順。減速が 0.1kt 未満のタックは起こりえないので誤検出として除外。'
    + '風軸が180°ずれているとタックとジャイブが入れ替わるため、'
    + 'その場合は風軸を手動設定してください';
  let html = `<div class="vl-tacks"><div class="vl-note" title="${escapeHtml(help)}">`
    + `検出 タック ${count('tack')}回／ジャイブ ${count('gybe')}回（地図のピン T/G）</div>`;
  for (const kind of ['tack', 'gybe']) {
    const label = MANEUVER_LABEL[kind];
    html += `<div class="vl-tacks-title" title="${escapeHtml(help)}">${icon('award')} ${label} top3（前後3秒の減速が小さい順）</div>`;
    const top = maneuverTop[kind];
    if (!top.length) { html += `<div class="vl-note">前後3秒を切り出せる${label}がありません。</div>`; continue; }
    const body = top.map((r, i) => {
      const t = r.track;
      const sw = `<span class="legend-swatch" style="background:${escapeHtml(t.color || '#888')}"></span>`;
      const at = state.mode === 'elapsed' ? r.tMs - (t.tRange?.start ?? 0) : r.tMs;
      return `<tr class="vl-tack-row" data-seek="${r.tMs}" data-track="${state.tracks.indexOf(t)}" title="押すとこの${label}の3秒前へ移動">`
        + `<td><span class="vl-rank vl-rank-${kind}">${i + 1}</span></td>`
        + `<td class="vl-boat">${sw}<span class="vl-name">${escapeHtml(t.name || t.id || '')}</span></td>`
        + `<td>${escapeHtml(formatClock(at, state.mode))}</td>`
        + `<td>${r.entryKt.toFixed(1)}→${r.minKt.toFixed(1)}<span class="vl-sub">出 ${r.exitKt.toFixed(1)}</span></td>`
        + `<td>−${r.dropKt.toFixed(1)}</td></tr>`;
    }).join('');
    html += '<table class="vl-table"><thead><tr><th></th><th>艇</th><th>時刻</th><th>入り→最低<br>[kt]</th><th>減速<br>[kt]</th></tr></thead>'
      + `<tbody>${body}</tbody></table>`;
  }
  return `${html}</div>`;
}

// 時間[ms]を「4分30秒」「45秒」の形で表す(比較区間の長さの表示用)。
function formatDurationJa(ms) {
  const sec = Math.floor(Math.max(0, ms || 0) / 1000);
  const m = Math.floor(sec / 60), s = sec % 60;
  return m ? `${m}分${String(s).padStart(2, '0')}秒` : `${s}秒`;
}

const WIND_SOURCE_LABEL = { estimated: 'GPS推定', manual: '手動設定', mixed: 'GPS推定+手動設定' };
const LEVEL_SHORT = { high: '高', medium: '中', low: '低', unavailable: '推定不可' };

// VMGネオンの凡例(#stage 右下オーバーレイ)。VMG ON なら勝者0件でも表示し、
// 比較の信頼度・比較区間の長さ・理由・各艇の風軸(出所と信頼度)と参加時間中の勝率を示す。
// 比較不能(unavailable)のときは勝率を出さない。勝者再計算時のみ更新。
function renderVmgLegend() {
  const el = $('vmg-legend');
  if (!el) return;
  $('vmg-dock')?.classList.toggle('hidden', !vmgOn);
  if (!vmgOn) { el.className = 'hidden'; el.innerHTML = ''; return; }
  const visible = state.tracks.filter((t) => t.visible);
  const a = vmgAssessment;
  const level = a?.level ?? 'unavailable';
  const available = level !== 'unavailable';
  const label = a ? formatConfidenceLabel(a) : '比較不能：分析できませんでした';

  // 説明文はホームの使い方ガイドへ移した。見出しの title にだけ残す(推定値であることの注記を含む)。
  const titleHelp = '30秒ごとに、同じ走種で比較できる艇のうち VMG（推定風軸方向の前進成分）が最も良い艇を発光。'
    + '風軸は GPS からの推定値（または手動設定）で、実測値ではありません。';
  let html = `<div class="vl-title" title="${escapeHtml(titleHelp)}">${icon('award')} VMGネオン</div>`
    + `<div class="vl-conf vl-conf-${escapeHtml(level)}">${escapeHtml(label)}</div>`;
  if (a) {
    // 合計は時刻の和集合。別の艇の組が同時刻に別の走種で比較されると、走種別の和は合計を上回る。
    html += '<div class="vl-compare" title="別の艇の組で同じ時刻に両走種を比較する場合、走種別の和は合計を上回ります">'
      + `比較区間 合計 ${escapeHtml(formatDurationJa(a.comparableMs))}（時刻の重複を除く）`
      + `（クローズ ${escapeHtml(formatDurationJa(a.byPointOfSail.upwind))}`
      + `／ランニング ${escapeHtml(formatDurationJa(a.byPointOfSail.downwind))}）</div>`;
  }
  if (a && a.reasons.length) {
    const items = a.reasons.map((r) => `<li>${escapeHtml(r.message)}</li>`).join('');
    html += `<details class="vl-reasons"><summary>判定の理由（${a.reasons.length}件）</summary><ul>${items}</ul></details>`;
  }
  if (a) {
    // 比較全体の理由には参加艇の風軸理由しか入らないため、比較に参加していない艇も含め全艇分を別に示す
    const items = windAxisReasonRows(visible, a.perTrack).map((r) => {
      const sub = r.reasons.map((m) => `<li>${escapeHtml(m)}</li>`).join('');
      return `<li>${escapeHtml(r.track.name || r.track.id || '')}：${escapeHtml(r.head)}`
        + `${r.participating ? '' : '（比較に不参加）'}${sub ? `<ul>${sub}</ul>` : ''}</li>`;
    }).join('');
    if (items) html += `<details class="vl-reasons vl-wind-reasons"><summary>各艇の風軸の判定理由</summary><ul>${items}</ul></details>`;
  }

  const share = available ? summarizeNeonShare(vmgWinners, visible, vmgParticipation || new Map()) : null;
  const rateCell = (rate, partMs) => (rate == null
    ? '<td class="vl-na">—</td>'
    : `<td>${Math.round(rate * 100)}%<span class="vl-sub">${escapeHtml(formatDurationJa(partMs))}</span></td>`);
  const body = visible.map((t, i) => {
    const sw = `<span class="legend-swatch" style="background:${escapeHtml(t.color || '#888')}"></span>`;
    const name = escapeHtml(t.name || t.id || '');
    const w = a?.perTrack?.get(t)?.windAxis;
    const src = w?.source ? WIND_SOURCE_LABEL[w.source] : 'なし';
    const windTitle = w ? formatConfidenceLabel(w, { unavailableLabel: '風軸推定不可' }) : '';
    const windCell = `<td class="vl-wind" title="${escapeHtml(windTitle)}">${escapeHtml(src)}`
      + `<span class="vl-sub">信頼度 ${escapeHtml(LEVEL_SHORT[w?.level ?? 'unavailable'])}</span></td>`;
    let cells = '';
    if (share) {
      const r = share.rows[i];
      if (r.upwind == null && r.downwind == null) {
        // 比較区間はあるが、区間内の有効な VMG サンプルが足りず勝敗の判定に参加できなかった艇は出し分ける
        const hasSegments = (a?.perTrack?.get(t)?.comparableMs ?? 0) > 0;
        cells = `<td class="vl-na" colspan="2">${hasSegments ? '—（比較できるサンプル不足）' : '—（比較区間なし）'}</td>`;
      } else {
        cells = rateCell(r.upwind, r.upwindParticipationMs) + rateCell(r.downwind, r.downwindParticipationMs);
      }
    }
    return `<tr><td class="vl-boat">${sw}<span class="vl-name">${name}</span></td>${cells}${windCell}</tr>`;
  }).join('');
  const head = share
    ? '<tr><th>艇</th><th>クローズ<br>勝率</th><th>ランニング<br>勝率</th><th>風軸</th></tr>'
    : '<tr><th>艇</th><th>風軸</th></tr>';
  html += `<table class="vl-table"><thead>${head}</thead><tbody>${body}</tbody></table>`;
  if (share) html += '<div class="vl-note">勝率の下の時間は参加時間。— は比較に参加していない走種。</div>';
  html += maneuverTopHtml();

  el.className = '';
  el.innerHTML = html;
  placeSpeedPanelDefault(); // 凡例の高さが変わるので、未移動ならその上へ付け直す
}

// 速度の推移パネル(#speed-panel)。可視艇の速度を1つのグラフに重ねる。再生時刻を中央に置いた幅 speedWindowMs の窓を
// 表示し、再生につれて右から左へ流れる(赤い縦線 = 再生時刻は常に中央)。ホイール / −+ で横軸(時間の幅)だけを変え、
// 縦軸は練習全体の最大速度で固定する。背景はクローズ(薄い灰色)/リーチング(橙)/ランニング(濃い灰色)の推定走種。
// 系列は表示範囲の前後に余裕を持たせて作り、窓がその外に出たとき・窓幅が変わったときだけ作り直す。
// パネルは #stage 内でドラッグ移動・右下で拡大縮小でき、位置と大きさは localStorage に保持(この端末のブラウザ内のみ)。
// 未移動のうちは VMG 凡例の上(凡例が無ければマップ右下)に置く。
let speedChart = null;
let speedChartKey = ''; // 作り直しが必要な条件(範囲・整列・可視艇)。変われば Chart を作り直す
let speedDataRange = null; // 今の系列を作った範囲と集計幅
let speedChartNow = 0;
const SPEED_WINDOW_KEY = 'sailviz_speed_window_ms';
let speedWindowMs = SPEED_WINDOW_DEFAULT_MS;
try {
  const w = Number(globalThis.localStorage?.getItem(SPEED_WINDOW_KEY));
  if (Number.isFinite(w) && w >= SPEED_WINDOW_MIN_MS) speedWindowMs = w;
} catch { /* noop */ }
function destroySpeedChart() {
  speedChart?.destroy();
  speedChart = null;
  speedChartKey = '';
  speedDataRange = null;
}
const speedCursorPlugin = {
  id: 'speedCursor',
  afterDatasetsDraw(chart) {
    const { ctx, chartArea: a, scales: { x } } = chart;
    if (!a || speedChartNow < x.min || speedChartNow > x.max) return;
    const px = x.getPixelForValue(speedChartNow);
    ctx.save();
    ctx.strokeStyle = '#d93025';
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(px, a.top); ctx.lineTo(px, a.bottom); ctx.stroke();
    ctx.restore();
  },
};
// クローズ/リーチング/ランニングの背景(下バーと同じ色 SAIL_BAND_FILL)。帯は軸時刻。
const speedBandPlugin = {
  id: 'speedBands',
  beforeDatasetsDraw(chart) {
    const { ctx, chartArea: a, scales: { x } } = chart;
    if (!a) return;
    ctx.save();
    for (const b of sailBands) {
      if (b.end < x.min || b.start > x.max) continue;
      const x0 = Math.max(a.left, x.getPixelForValue(b.start)), x1 = Math.min(a.right, x.getPixelForValue(b.end));
      ctx.fillStyle = SAIL_BAND_FILL[b.kind];
      ctx.fillRect(x0, a.top, x1 - x0, a.bottom - a.top);
    }
    ctx.restore();
  },
};
// タック/ジャイブの時刻を横軸のすぐ上に小さく T/G で打つ(艇の色。top3 は地図のピンと同じ金色/水色に順位)。艇ごとに段を分ける。
const speedManeuverPlugin = {
  id: 'speedManeuvers',
  afterDatasetsDraw(chart) {
    const { ctx, chartArea: a, scales: { x } } = chart;
    if (!a) return;
    const visible = state.tracks.filter((t) => t.visible);
    const marks = maneuverAxisMarks(maneuverPins, visible, { mode: state.mode, min: x.min, max: x.max });
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const m of marks) {
      const px = x.getPixelForValue(m.x), cy = a.bottom - 4.5 - m.lane * 9, r = 4;
      const top = m.rank != null ? (m.kind === 'tack' ? { fill: '#f1c40f', text: '#3d2e00' } : { fill: '#5dade2', text: '#0b3550' }) : null;
      ctx.beginPath();
      ctx.arc(px, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = top ? top.fill : m.color;
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = top ? m.color : '#fff';
      ctx.stroke();
      ctx.fillStyle = top ? top.text : '#fff';
      ctx.font = 'bold 6px sans-serif';
      ctx.fillText(top ? String(m.rank) : (m.kind === 'tack' ? 'T' : 'G'), px, cy + 0.5);
    }
    ctx.restore();
  },
};
function speedAxisRange() {
  return state.crop && state.crop.end > state.crop.start ? state.crop : globalRange(state.tracks, state.mode);
}
function updateSpeedChart(now) {
  speedChartNow = now;
  const panel = $('speed-panel');
  const range = speedAxisRange();
  const visible = state.tracks.filter((t) => t.visible);
  const show = $('speed-panel-toggle').checked && visible.length > 0 && range.end > range.start;
  if (panel.classList.contains('hidden') === show) {
    panel.classList.toggle('hidden', !show);
    if (show) placeSpeedPanel();
  }
  if (!show) { destroySpeedChart(); return; }
  const key = [range.start, range.end, state.mode,
    ...visible.map((t) => `${t.color}:${t.name}:${t.points.length}`)].join('|');
  if (!speedChart || key !== speedChartKey) {
    destroySpeedChart();
    speedChart = renderChart($('speed-canvas'), {
      datasets: [], from: range.start, to: range.end, fmtX: (v) => formatClock(v, state.mode), yBeginAtZero: true,
      plugins: [speedBandPlugin, speedManeuverPlugin, speedCursorPlugin],
    });
    speedChart.options.scales.y.max = speedYMaxKt(visible, { range, mode: state.mode }) ?? undefined;
    speedChartKey = key;
  }
  const view = followWindow(now, speedWindowMs);
  const bucketMs = bucketMsForWindow(speedWindowMs);
  // 表示範囲が系列の外に出た(範囲の端は除く)・集計幅が変わったときだけ系列を作り直す
  const d = speedDataRange;
  const outside = !d || d.bucketMs !== bucketMs
    || (view.min < d.start && d.start > range.start) || (view.max > d.end && d.end < range.end);
  if (outside) {
    const dr = dataRangeFor(now, speedWindowMs, range);
    speedChart.data.datasets = dr.end > dr.start
      ? speedChartDatasets(visible, { range: dr, mode: state.mode, bucketMs }) : [];
    speedDataRange = { ...dr, bucketMs };
  }
  speedChart.options.scales.x.min = view.min;
  speedChart.options.scales.x.max = view.max;
  $('speed-window-label').textContent = `${Math.round(speedWindowMs / 1000)}秒`;
  speedChart.update('none');
}
function zoomSpeedChart(dir) {
  const range = speedAxisRange();
  speedWindowMs = zoomWindowMs(speedWindowMs, dir, { maxMs: range.end - range.start });
  try { globalThis.localStorage?.setItem(SPEED_WINDOW_KEY, String(speedWindowMs)); } catch { /* noop */ }
  updateSpeedChart(playback.getNow());
}
$('speed-panel-body').addEventListener('wheel', (e) => {
  e.preventDefault();
  zoomSpeedChart(e.deltaY < 0 ? 1 : -1);
}, { passive: false });
$('speed-zoom-in').addEventListener('click', () => zoomSpeedChart(1));
$('speed-zoom-out').addEventListener('click', () => zoomSpeedChart(-1));

const SPEED_PANEL_KEY = 'sailviz_speed_panel'; // {left, top, width, height}(#stage 内の px)。未移動なら無し
const SPEED_PANEL_SHOW_KEY = 'sailviz_speed_panel_hidden';
const SPEED_PANEL_TOP_MIN = 50; // 回転コントロールの下
let speedPanelPlaced = null; // 利用者が動かした/大きさを変えた位置。null の間は既定位置に追従
let speedResizing = null; // パネル本体(右下ハンドル)を押したときの大きさ。離したときに変わっていれば利用者の操作として保存する
try {
  const saved = JSON.parse(globalThis.localStorage?.getItem(SPEED_PANEL_KEY) || 'null');
  if (saved && ['left', 'top', 'width', 'height'].every((k) => Number.isFinite(saved[k]))) speedPanelPlaced = saved;
  if (globalThis.localStorage?.getItem(SPEED_PANEL_SHOW_KEY) === '1') $('speed-panel-toggle').checked = false;
} catch { /* noop */ }

// パネルを #stage 内に収める(はみ出す大きさは縮める)。#stage が非表示(大きさ0)の間は何もしない。
function setSpeedPanelBox({ left, top, width, height }) {
  const panel = $('speed-panel');
  const sw = $('stage').clientWidth, sh = $('stage').clientHeight;
  if (!sw || !sh) return;
  const w = Math.min(width, sw), h = Math.min(height, sh);
  panel.style.width = `${Math.round(w)}px`;
  panel.style.height = `${Math.round(h)}px`;
  panel.style.left = `${Math.round(Math.max(0, Math.min(left, sw - w)))}px`;
  panel.style.top = `${Math.round(Math.max(0, Math.min(top, sh - h)))}px`;
}
function placeSpeedPanel() {
  if (speedPanelPlaced) setSpeedPanelBox(speedPanelPlaced);
  else placeSpeedPanelDefault();
}
function placeSpeedPanelDefault() {
  const panel = $('speed-panel');
  if (speedPanelPlaced || panel.classList.contains('hidden')) return;
  const stage = $('stage').getBoundingClientRect();
  if (!stage.width || !stage.height) return;
  const width = 380, height = 220;
  const legend = $('vmg-legend');
  const legendShown = !$('vmg-dock').classList.contains('hidden') && !$('vmg-dock').classList.contains('collapsed')
    && !legend.classList.contains('hidden');
  if (legendShown) {
    const r = legend.getBoundingClientRect();
    setSpeedPanelBox({ left: r.right - stage.left - width, top: Math.max(SPEED_PANEL_TOP_MIN, r.top - stage.top - height - 8), width, height });
  } else {
    setSpeedPanelBox({ left: stage.width - width - 34, top: stage.height - height - 10, width, height });
  }
}
function saveSpeedPanelBox() {
  const p = $('speed-panel');
  speedPanelPlaced = { left: p.offsetLeft, top: p.offsetTop, width: p.offsetWidth, height: p.offsetHeight };
  try { globalThis.localStorage?.setItem(SPEED_PANEL_KEY, JSON.stringify(speedPanelPlaced)); } catch { /* noop */ }
}

// ドラッグ移動(見出しバーをつかむ)。
let speedDrag = null;
$('speed-panel-bar').addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target.closest('button')) return;
  const p = $('speed-panel');
  speedDrag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: p.offsetLeft, top: p.offsetTop };
  e.currentTarget.setPointerCapture(e.pointerId);
  e.preventDefault();
});
$('speed-panel-bar').addEventListener('pointermove', (e) => {
  if (!speedDrag || e.pointerId !== speedDrag.id) return;
  const p = $('speed-panel');
  setSpeedPanelBox({ left: speedDrag.left + e.clientX - speedDrag.x, top: speedDrag.top + e.clientY - speedDrag.y,
    width: p.offsetWidth, height: p.offsetHeight });
});
const endSpeedDrag = (e) => {
  if (!speedDrag || e.pointerId !== speedDrag.id) return;
  speedDrag = null;
  saveSpeedPanelBox();
};
$('speed-panel-bar').addEventListener('pointerup', endSpeedDrag);
$('speed-panel-bar').addEventListener('pointercancel', endSpeedDrag);

// 拡大縮小(CSS resize の右下ハンドル)。押している間の大きさの変化だけを保存する
// (マップの大きさに合わせてこちらで縮めた分は保存しない)。
$('speed-panel').addEventListener('pointerdown', (e) => {
  const p = e.currentTarget;
  if (!e.target.closest('#speed-panel-bar')) speedResizing = { w: p.offsetWidth, h: p.offsetHeight };
});
window.addEventListener('pointerup', () => {
  if (!speedResizing) return;
  const before = speedResizing;
  speedResizing = null;
  const p = $('speed-panel');
  if (p.offsetWidth !== before.w || p.offsetHeight !== before.h) {
    setSpeedPanelBox({ left: p.offsetLeft, top: p.offsetTop, width: p.offsetWidth, height: p.offsetHeight });
    saveSpeedPanelBox();
  }
});
// マップの大きさが変わったら(ウィンドウ・動画パネル開閉)収め直す。
new ResizeObserver(() => { if (!$('speed-panel').classList.contains('hidden')) placeSpeedPanel(); }).observe($('stage'));

function setSpeedPanelShown(on) {
  $('speed-panel-toggle').checked = on;
  try { globalThis.localStorage?.setItem(SPEED_PANEL_SHOW_KEY, on ? '0' : '1'); } catch { /* noop */ }
  updateSpeedChart(playback.getNow());
}
$('speed-panel-toggle').addEventListener('change', (e) => setSpeedPanelShown(e.target.checked));
$('speed-panel-close').addEventListener('click', () => setSpeedPanelShown(false));

// elapsedモードでの軸オフセット(基準トラック開始)。軸時刻⇄絶対時刻の変換に使う。
function currentBase() {
  const refTrack = state.tracks.find((t) => t.visible) || null;
  return state.mode === 'elapsed' && refTrack ? (refTrack.tRange?.start ?? 0) : 0;
}

let mapRot = 0; // マップ回転角(ラジアン、表示のみ・保存しない)。fitTransform後に再適用。
let windUp = false; // 風軸を常に画面上へ向けるモード(再生時刻の推定風向に追従)。保存しない。

// windUp時: その時刻をカバーする全艇の推定風向の円周中央値を求め、風向が真上を向く回転(rot=-風向)を適用する。
// カバーする艇が無い時刻は回転を据え置きし、ラベルに「推定なし」を示す。
// ラベル/スライダーは「風向そのもの」を表示(例: 風160°→160°表示)。
// B4-P2-1: elapsed モードでは各艇が自艇の tRange.start を基準にした絶対時刻で系列を引く。
// 風軸ストリップ描画が「各艇を自艇の tRange.start でオフセット」するのと同じ規約に合わせる。
// B4-P3-1: 各艇ごとの値を集めた values.length をカバー艇数に使い、二重集計を解消する。
function applyWindUpRotation(now) {
  const visible = state.tracks.filter((t) => t.visible);
  if (visible.length === 0) return;
  // 各艇ごとの絶対時刻で系列を照会し、カバーする艇の値を集める。
  // elapsed モードでは各艇が自艇の tRange.start+now を絶対時刻として使う(B4-P2-1)。
  // absolute モードでは now がそのまま絶対時刻。両モードとも同じ経路で処理する。
  const values = [];
  for (const tr of visible) {
    const absT = state.mode === 'elapsed' ? (tr.tRange?.start ?? 0) + now : now;
    const series = windSeriesByTrack.get(tr) ?? [];
    if (!series || series.length === 0) continue;
    if (absT < series[0].tMs || absT > series[series.length - 1].tMs) continue;
    const v = windDirAt(series, absT);
    if (v != null) values.push(v);
  }
  const windupLabel = $('windup-label');
  if (values.length === 0) {
    // カバーする艇が無い: 回転は据え置き。ラベルに「推定なし」を表示。
    if (windupLabel) windupLabel.title = '推定風軸を常に画面上に向ける（この時刻は風軸の推定なし）';
    $('rotate-label').textContent = '—°（風軸推定なし）';
    return;
  }
  const dir = circMedianDeg(values); // カバーした艇の円周中央値
  mapRot = (-dir * Math.PI) / 180; // 回転(風を真上へ)
  state.transform.rot = mapRot;
  const d = Math.round(((dir % 360) + 360) % 360); // 表示は風向そのもの
  $('rotate-slider').value = String(d);
  $('rotate-label').textContent = `${d}°`;
  if (windupLabel) {
    windupLabel.title = `推定風軸を常に画面上に向ける（${values.length}艇の推定の中央値）`;
  }
}

// 回転ラベル/スライダーを、現在の上向き方位(= -mapRot)に同期する。
// windUp を解除して手動へ戻すときに使う。上向き方位で統一しているので数字は据え置きになる。
function syncRotateControlToMapRot() {
  const d = ((Math.round((-mapRot * 180) / Math.PI) % 360) + 360) % 360;
  $('rotate-slider').value = String(d);
  $('rotate-label').textContent = `${d}°`;
}

// 背景地図(dataURL)を Image に load し、読み込めたら再描画する。実行時フィールド img を持つ。
function setBasemap(bm) {
  if (!bm || !bm.image) { state.basemap = null; return; }
  const img = new Image();
  img.onload = () => { if (state.basemap && state.basemap.img === img) draw(); };
  img.src = bm.image;
  state.basemap = { image: bm.image, bounds: bm.bounds, z: bm.z ?? null, seaColor: bm.seaColor ?? null, img };
}

// 同一オリジンのプロキシ経由で地理院タイルを1枚 Image として読む(canvas 非汚染)。
// 欠損(海域等)は null を返し合成側で飛ばす。
function loadTileImage(z, x, y) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = `/api/basemap/pale/${z}/${x}/${y}.png`;
  });
}

// 現在の背景地図が bounds を内包しているか(はみ出しの検出用)。
function basemapCovers(bounds) {
  const b = state.basemap?.bounds;
  return !!b
    && bounds.minLat >= b.minLat && bounds.maxLat <= b.maxLat
    && bounds.minLon >= b.minLon && bounds.maxLon <= b.maxLon;
}

// 全トラックの外接矩形を覆う背景地図を用意する。通常は初回CSVで1回だけだが、
// 2つ目以降のCSVで軌跡が現地図の外へ広がったら、全トラックを覆う地図に取り直す。
// 被覆内なら何もしない(無駄な再取得はしない)。失敗は非ブロッキング(ログのみ)。
let basemapFetching = false;
async function ensureBasemap() {
  if (basemapFetching) return;
  const bounds = computeBounds(state.tracks);
  if (!bounds || basemapCovers(bounds)) return;
  basemapFetching = true;
  let ok = false;
  try {
    const plan = planBasemap(bounds);
    const result = await stitchBasemap(plan, {
      fetchTile: loadTileImage,
      createCanvas: (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; },
    });
    setBasemap(result); // load 後に draw() される
    ok = true;
  } catch (e) {
    console.warn('背景地図の取得に失敗', e);
  } finally {
    basemapFetching = false;
  }
  // 取得成功後、取得中に更にトラックが増えて未被覆なら取り直す(収束する)。
  // 失敗時は再帰しない(無限リトライ防止)。
  if (ok) {
    const after = computeBounds(state.tracks);
    if (after && !basemapCovers(after)) ensureBasemap();
  }
}

function recomputeView() {
  const bounds = computeBounds(state.tracks);
  if (bounds) state.transform = fitTransform(bounds, mapCanvas.width, mapCanvas.height);
  state.transform.rot = mapRot;
  const range = globalRange(state.tracks, state.mode);
  state.crop = { ...range };
  playback.setRange(range);
  recomputeWindAxis();
}

function draw() {
  const now = playback.getNow();
  const range = globalRange(state.tracks, state.mode);
  // 基準トラック = 最初の可視トラック。elapsed の 0起点、lat/lon無しタグの補間位置、
  // および elapsed 軸へのタグ変換の基準に使う。elapsed で開始時刻の異なる複数トラックを
  // 重ねた場合、タグは基準トラックの開始を0とした軸上に配置される（start-together比較の規約）。
  const refTrack = state.tracks.find((t) => t.visible) || null;
  const base = currentBase();
  const axisEvents = remapEventsToAxis(state.events, state.mode, base);
  // 動画を [開始, 開始+長さ](ずれ offsetMs 込み)の区間としてタイムライン軸に変換(長さ不明なら点)
  const axisVideos = remapEventsToAxis(displayVideos().map(({ v }) => videoSpan(v)), state.mode, base);
  // ピンを軸時刻へ変換(タグ/動画と同様、絶対時刻で保持)
  const axisPins = remapEventsToAxis(state.pins.map((t) => ({ t })), state.mode, base).map((e) => e.t);

  // 風軸を上に向けるモード: drawScene の前に回転を現在時刻の風向へ更新する。
  if (windUp) applyWindUpRotation(now);

  drawScene(mapCtx, {
    transform: state.transform, tracks: state.tracks, events: state.events,
    marks: state.marks, sessionTracks: state.sessionTracks, activeVideoId: currentVideo?.id,
    videoIcons: videoPlacements().map(({ v, pos }) => ({ id: v.id, lat: pos.lat, lon: pos.lon, badge: pos.badge })),
    now, mode: state.mode, crop: state.crop, referenceTrack: refTrack,
    vmgWinners, maneuverPins: vmgOn ? maneuverPins : [], basemap: state.basemap,
  });
  timeline.render({ range, crop: state.crop, now, events: axisEvents, pending: pendingStart, videos: axisVideos, pins: axisPins, bands: sailBands });
  // 風軸ストリップ: 可視トラックの推定風向を軸時刻へ変換して重ね描き(色はマップと同じ)。
  // elapsed では各トラックを自身の開始で0起点にする(start-together規約。map描画と同じ)。
  const windSeries = state.tracks
    .filter((t) => t.visible && (windSeriesByTrack.get(t) || []).length)
    .map((t) => {
      const off = state.mode === 'elapsed' ? (t.tRange?.start ?? 0) : 0;
      return {
        color: t.color,
        series: windSeriesByTrack.get(t).map((p) => ({ tMs: p.tMs - off, windFromDeg: p.windFromDeg })),
      };
    });
  windstrip.render({ range, series: windSeries, now });
  updateSpeedChart(now);
  $('clock').textContent = range.end > range.start ? formatClock(now, state.mode) : '--:--:--';
  $('drop-zone').classList.toggle('hidden', state.tracks.length > 0 || state.events.length > 0);
}

function formatClock(now, mode) {
  if (mode === 'elapsed') {
    const s = Math.max(0, Math.floor(now / 1000));
    return `+${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }
  const d = new Date(now);
  return d.toLocaleTimeString('ja-JP', { hour12: false });
}

async function loadFiles(fileList) {
  const tracksBefore = state.tracks.length;
  for (const file of fileList) {
    if (file.type.startsWith('video/') || /\.(mp4|mov|webm|m4v)$/i.test(file.name)) {
      await addVideo(file);
      continue;
    }
    const text = await file.text();
    const { header, rows } = parseCsv(text);
    const type = detectType(header);
    if (type === 'gps') addTrack(file.name, header, rows);
    else if (type === 'tag') addTags(header, rows);
    else statusEl.textContent = `未対応の列構成: ${file.name}`;
  }
  recomputeView();
  draw();
  renderSidebar();
  // 初回CSV取込時のみ背景地図を取得(GPSトラックがあり未取得のとき)。非ブロッキング。
  if (state.tracks.length) ensureBasemap();
  // GPS が増えたら(初回・後付け)今日の練習サマリを作り直して自動表示する。
  const ds = applyDaySummary(
    daySummaryAfterGpsLoad(currentDaySummary(), state.tracks, tracksBefore, daySummaryOpts()));
  if (ds.autoOpen) openDaySummary(ds.summary);
  // GPS が増えたら、動画フォルダからその日の動画を自動で取り込む(待たない)。
  if (state.tracks.length > tracksBefore) { autoLinkPracticeVideos(); loadPracticeDayMedia(); }
}

// ドロップされた動画を、その瞬間の再生位置(絶対時刻)に紐付けて登録。
let videoSeq = 0;
// この画面が知っている動画のキー(name + t)。練習を開いた時点の動画・自分で足した動画・自分で消した動画。
// 全体保存の直前に、これに無いサーバーの動画(開いた後に他のメンバーが追記したもの)だけを取り込む。
const knownVideoKeys = new Set();
// 自動取込の世代。練習を切り替えたら進め、走査中に切り替わった古い結果は捨てる。
let autoLinkGen = 0;
// サーバーの動画一覧のうち、この画面が知らないものを未リンク動画として足す。足した本数を返す。
function mergeRemoteVideos(remote) {
  const { videos, added } = mergeUnknownRemote(state.videos, remote, knownVideoKeys);
  if (!added.length) return 0;
  state.videos = videos;
  for (const v of added) knownVideoKeys.add(videoKey(v));
  videoSeq = Math.max(videoSeq, nextVideoSeq(state.videos));
  return added.length;
}
// ---- 練習日のアップロード済み動画と、アプリで記録した艇の軌跡(サーバーから読むだけ) ----
let uploadedApi = [];      // GET /api/orgs/:orgId/practice/:date/videos
let daySessions = [];      // GET /api/orgs/:orgId/practice/:date/sessions
let daySessionTracksById = {}; // 動画アイコンを置く全艇の軌跡 { [sessionId]: 項目 }(Web の艇を含む。描画は state.sessionTracks)
let dayMediaGen = 0;
const deletedUploadIds = new Set();  // この画面で消した動画(読み込み中の一覧が後から届いても戻さない)
const uploadedPlayables = new Map(); // uploadId → 再生用の項目(url は開くたびに取り直す)

function clearDayMedia() {
  dayMediaGen++;
  uploadedApi = []; daySessions = []; state.sessionTracks = []; daySessionTracksById = {};
}
// 開いている練習の日付(JST 'YYYY-MM-DD')。分からなければ null。
function practiceDateString() {
  const ms = state.practiceDate ?? state.tracks[0]?.tRange?.start ?? null;
  const ymd = jstYmd(ms);
  if (!ymd) return null;
  return `${ymd.year}-${String(ymd.month).padStart(2, '0')}-${String(ymd.day).padStart(2, '0')}`;
}
// その日のアップロード済み動画と艇の記録を読む。読めない(所属外・未ログイン・通信失敗)ときは黙ってスキップして一行だけ出す。
async function loadPracticeDayMedia() {
  const gen = ++dayMediaGen;
  const orgId = getActiveOrgId();
  const date = practiceDateString();
  if (!orgId || !date) { uploadedApi = []; daySessions = []; state.sessionTracks = []; daySessionTracksById = {}; draw(); renderSidebar(); return; }
  try {
    const [vids, sessions] = await Promise.all([apiListDayVideos(orgId, date), apiListDaySessions(orgId, date)]);
    // 全艇の軌跡を読む(sessions が配列でない異常応答は今までどおり例外 → 下の catch で一行出す)。
    const fetched = await Promise.all(sessions.map(async (se) => {
      try { return await apiGetSessionTrack(se.id); } catch { return null; }
    }));
    if (gen !== dayMediaGen) return;
    // 重ね描きはアプリで記録した艇だけ、動画アイコンは全艇(Web の艇は state.tracks に切り取り範囲つきで既にある)。
    const { drawn, bySession } = dayTrackEntries(sessions, fetched, PALETTE);
    uploadedApi = withoutDeleted(vids, deletedUploadIds);
    daySessions = Array.isArray(sessions) ? sessions : [];
    state.sessionTracks = drawn;
    daySessionTracksById = bySession;
  } catch {
    if (gen !== dayMediaGen) return;
    uploadedApi = []; daySessions = []; state.sessionTracks = []; daySessionTracksById = {};
    statusEl.textContent = 'この日のアップロード動画・艇の記録は読み込めませんでした';
  }
  draw(); renderSidebar();
}
// 表示する動画 [{ m: mergeVideos の1件, v: 再生・コメント用の項目 }]。旧は state.videos の項目そのもの。
function displayVideos() {
  return mergeVideos(state.videos, uploadedApi).map((m) => {
    if (m.source === 'legacy') return { m, v: state.videos.find((x) => x.id === m.id) };
    let v = uploadedPlayables.get(m.id);
    if (!v) { v = { id: `up:${m.id}`, uploadId: m.id, url: null }; uploadedPlayables.set(m.id, v); }
    Object.assign(v, { name: m.name, t: m.t, durationMs: m.durationMs, offsetMs: m.offsetMs, canDelete: canDeleteUploaded(m) });
    return { m, v };
  }).filter((x) => x.v);
}
// アイコンを置く: 撮った艇の軌跡(sessionId つき。Web の艇を含む全艇)の上だけ。置けない動画はタイムラインのみ。
function videoPlacements() {
  const out = [];
  for (const { m, v } of displayVideos()) {
    const pos = placeVideoIcon(m, daySessionTracksById);
    if (pos) out.push({ m, v, pos });
  }
  return out;
}
function firstVisibleTrack() { return state.tracks.find((t) => t.visible) || null; }
function nowAbsolute() {
  const r = firstVisibleTrack();
  return state.mode === 'elapsed' && r ? (r.tRange?.start ?? 0) + playback.getNow() : playback.getNow();
}
// 時刻 t(絶対ms) に動画を配置。src を渡すと status に配置理由を表示。
function placeVideo(file, t, durationMs, src) {
  const url = URL.createObjectURL(file);
  const v = { id: `vid${videoSeq++}`, t, url, name: file.name, durationMs, fileSig: fileSignature(file) };
  state.videos.push(v);
  knownVideoKeys.add(videoKey(v));
  if (src) statusEl.textContent = `動画「${file.name}」を${src}に配置しました`;
  if (v.durationMs == null) loadVideoDuration(v); // mvhdで取れなければ要素から補完
  return v;
}

async function addVideo(file) {
  if (!firstVisibleTrack()) { statusEl.textContent = '先にGPS軌跡を読み込んでください'; return; }
  // 埋め込み撮影時刻から録画開始を求めて優先(端末差は embeddedStartMs が吸収)。moov だけ部分読みする。
  let meta = null;
  try { meta = await parseMp4TimesFromFile(file); } catch { /* パース失敗はフォールバック */ }
  const embedded = embeddedStartMs(meta, file.name);
  const range = globalRange(state.tracks, 'absolute');
  if (embedded != null && embedded >= range.start && embedded <= range.end) {
    const src = '埋め込み撮影時刻(録画開始)';
    placeVideo(file, embedded, meta.durationMs ?? null, src);
  } else {
    const src = embedded != null ? '現在位置(撮影時刻は軌跡範囲外)' : '現在の再生位置';
    placeVideo(file, nowAbsolute(), meta?.durationMs ?? null, src);
  }
}

// 保存フォルダハンドル(セッション内キャッシュ)。起動時に IndexedDB から復元。
let projectDir = null;

// フォルダ選択ダイアログを毎回開き、選ばれたフォルダを保存フォルダにして永続化する。
// startIn に前回フォルダを渡すことで、Finder が前回と同じ場所(反省データ)で開く。
// 一度でも反省データを選べば IndexedDB に記憶され、以後はそこから開く。
async function chooseProjectDir() {
  if (!window.showDirectoryPicker) {
    statusEl.textContent = 'このブラウザは非対応です（Chrome/Edge で開いてください）';
    return null;
  }
  let dir;
  try {
    dir = await window.showDirectoryPicker({ mode: 'readwrite', startIn: projectDir || 'documents' });
  } catch { return null; } // キャンセル
  projectDir = dir;
  try { await saveDirHandle(dir); } catch { /* 永続化失敗は致命ではない */ }
  return projectDir;
}

// 保存フォルダを確保する。未設定/権限切れなら選択ダイアログを開く。
async function ensureProjectDir() {
  if (projectDir && await ensurePermission(projectDir)) return projectDir;
  return chooseProjectDir();
}

// 現在の状態を store(API)へ書き出す。
async function saveProject() {
  // 保存の直前に GPS と照合する。削除・差し替え後なら作り直し、艇名・色は同期する。
  // 作り直しに失敗したら null になり、GPS と食い違う古いサマリは保存しない。
  const ds = applyDaySummary(refreshDaySummary(currentDaySummary(), state.tracks, daySummaryOpts()));
  // 開いた後に他のメンバーが追記した動画を足してから保存する(全体の上書きで消さない)。取れなければそのまま保存。
  const savingId = state.currentProjectId;
  if (savingId) {
    try {
      const remote = await store.readProjectVideos(savingId);
      if (state.currentProjectId === savingId && mergeRemoteVideos(remote)) { draw(); renderSidebar(); }
    } catch { /* 取得失敗は無視して保存を続ける */ }
  }
  const obj = serializeProject(state, { savedAt: new Date().toISOString() });
  // 既存の練習を開いている/一度保存済みなら同じ ID に上書き(後付けGPSで練習を増やさない)。
  // 新規は練習日時(ユーザー指定→データ時刻→now)から名前を採番し(衝突は分単位でずらす)、作って ID を受け取る。
  let name = state.currentProjectName;
  try {
    if (state.currentProjectId) {
      await store.writeProject(state.currentProjectId, obj);
    } else {
      const baseMs = state.practiceDate ?? earliestContentMs(obj) ?? Date.now();
      const existing = (await store.listProjects()).map((f) => f.name);
      const created = await store.createProject(uniqueProjectName(baseMs, existing), obj);
      state.currentProjectId = created.id;
      state.currentProjectName = name = created.name;
      if (currentVideo) showVideoComments(currentVideo); // 「保存するとコメントできます」から切り替える
      if (currentView === 'track') syncUrl({ replace: true }); // 新しい練習のアドレスに ID を付ける
    }
  } catch (e) {
    statusEl.textContent = `保存に失敗: ${e.message}`; return;
  }
  state.daySummarySaved = !!state.daySummary;
  invalidateProjectEntriesCache();
  statusEl.textContent = ds.error
    ? `保存しました: ${name}（サマリは計算に失敗したため保存していません）`
    : `保存しました: ${name}`;
}

// 選択した練習を ID で読み込み、state を置換する。name は表示用(一覧の名前)。成否を boolean で返す。
async function loadPractice(id, name = id) {
  if (state.tracks.length && !window.confirm('現在の内容を破棄して読み込みますか？')) {
    return false;
  }
  let data;
  try {
    data = deserializeProject(await store.readProject(id));
  } catch (e) {
    statusEl.textContent = `読込に失敗: ${e.message}`;
    return false;
  }
  closeVideoPanel(); // stale currentVideo を破棄（パネルが閉じていれば即 return）
  state.mode = data.mode;
  state.accuracyFilter = data.accuracyFilter;
  state.tracks = data.tracks;
  state.events = data.events;
  state.marks = data.marks;
  state.pins = data.pins;
  for (const v of state.videos) if (v.url) URL.revokeObjectURL(v.url); // blob URL リーク防止
  state.videos = data.videos; // url なし=未リンク
  autoLinkGen++;
  knownVideoKeys.clear();
  for (const v of state.videos) knownVideoKeys.add(videoKey(v));
  videoSeq = Math.max(videoSeq, nextVideoSeq(state.videos)); // 読み込んだ vidN と新しい動画の id を重ねない
  state.reflections = data.reflections;
  state.lockedReflections = new Set(data.lockedReflections);
  state.practiceDate = data.practiceDate ?? null;
  // 保存済み練習を開いても自動表示しない。サマリが無い(機能追加前)・GPSと食い違うときは
  // 黙って作り直す(次の保存で永続化)。
  applyDaySummary(daySummaryAfterPracticeLoad(data.daySummary, state.tracks, daySummaryOpts()));
  setBasemap(data.basemap || null); // 保存済み背景地図を復元(なければ消す)
  state.currentProjectId = id;
  state.currentProjectName = name;
  saveReflections(state.reflections); // localStorage にも反映
  $('align-mode').value = state.mode;
  $('accuracy-filter').checked = state.accuracyFilter;
  recomputeView(); // tracks から transform と既定 crop を再計算
  // 保存されたクロップ範囲が妥当なら復元(recomputeView の全域クロップを上書き)
  if (data.crop && data.crop.end > data.crop.start) {
    state.crop = { start: data.crop.start, end: data.crop.end };
    playback.setRange(state.crop);
  }
  renderSidebar();
  draw();
  const n = state.videos.length;
  statusEl.textContent = n
    ? `読込: ${name}。動画${n}本は未リンク（動画フォルダ取込で再リンク）`
    : `読込: ${name}`;
  autoLinkPracticeVideos(); // 動画フォルダからその日の動画を自動で取り込む(待たない)
  loadPracticeDayMedia(); // アップロード済み動画と艇の記録(待たない)
  // 動画の瞬間コメントを先に読んでおく(待たない)。前の練習の分は捨てる。
  videoComments.clear();
  videoComments.preload(practiceCommentSource(id));
  return true;
}

// ================= 今日の練習サマリ =================
// 状態遷移(作り直す・自動表示する・保存する)は daysummaryflow.js でテスト済み。
// ここはその結果を state と DOM に反映するだけにする。

// 開いているサマリの文脈。fromHome({ id, name })があればホームカードから開いた(練習は未読込)。
let dsContext = null;

function openDaySummary(summary, { fromHome = null } = {}) {
  dsContext = { fromHome };
  $('ds-modal-inner').innerHTML = renderDaySummaryHtml(summary, {
    canRecompute: !fromHome && state.tracks.length > 0,
    unsaved: !fromHome && !state.daySummarySaved,
  });
  $('ds-modal').hidden = false;
}

function closeDaySummary() {
  $('ds-modal').hidden = true;
  dsContext = null;
}

const currentDaySummary = () => ({ summary: state.daySummary, saved: state.daySummarySaved });
const daySummaryOpts = (extra = {}) => ({ marks: state.marks, ...extra });

// daysummaryflow の結果を state に反映する。計算失敗は null になっており(古いサマリは残さない)、
// ステータスバーに出す(GPS読込・保存自体は成功扱い)。
function applyDaySummary(r) {
  state.daySummary = r.summary;
  state.daySummarySaved = r.saved;
  if (r.error) {
    console.error(r.error);
    statusEl.textContent = 'サマリの計算に失敗しました';
  }
  return r;
}

// トップバー: 開く直前に GPS と照合する(削除・差し替え後なら作り直し、艇名・色は同期)。
$('ds-open').addEventListener('click', () => {
  const r = applyDaySummary(refreshDaySummary(currentDaySummary(), state.tracks, daySummaryOpts()));
  if (r.summary) openDaySummary(r.summary);
});

$('ds-modal').addEventListener('click', async (e) => {
  if (e.target === $('ds-modal')) { closeDaySummary(); return; } // 背景クリック
  const btn = e.target.closest('[data-ds-action]');
  if (!btn) return;
  const action = btn.dataset.dsAction;
  if (action === 'close') { closeDaySummary(); return; }
  if (action === 'recompute') {
    // 現在のマーク・風軸補正で作り直す。失敗したら null にしてモーダルを閉じる。
    const r = applyDaySummary(refreshDaySummary(currentDaySummary(), state.tracks, daySummaryOpts({ force: true })));
    if (r.summary) openDaySummary(r.summary); else closeDaySummary();
    return;
  }
  // 導線: ホームから開いた場合は先に練習を読み込む(確認ダイアログでキャンセルなら何もしない)
  const fromHome = dsContext?.fromHome ?? null;
  closeDaySummary();
  await runDaySummaryAction(action, { fromHomeId: fromHome?.id ?? null },
    { loadPractice: (id) => loadPractice(id, fromHome?.name), showTrack, setVmgOn, openReflectionEditor });
});

// ================= ホーム(直近の練習・全体目標・使い方ガイド) =================
// 直近の練習は /api/summaries の要約から選ぶ(本体は読まない)。全体目標は roadmap オーバーレイの予約キー(homeview.js)。

let topRecent = null; // ホームに出している直近の練習(要約)

async function renderTop() {
  $('top-app-guide').innerHTML = appGuideHtml();
  $('top-guide').innerHTML = guideHtml();
  const recentEl = $('top-recent');
  try {
    topRecent = latestPractice(await store.listSummaries());
    recentEl.innerHTML = recentPracticeHtml(topRecent);
  } catch (e) {
    topRecent = null;
    recentEl.innerHTML = `<p class="hs-note">練習一覧の取得に失敗しました: ${escapeHtml(e.message)}</p>`;
  }
  await renderTopGoals();
}

async function renderTopGoals() {
  const textEl = $('top-goal-text');
  let rm;
  try { rm = await store.readRoadmap(); } catch (e) {
    textEl.textContent = `目標の取得に失敗しました: ${e.message}`;
    textEl.classList.add('is-empty');
    $('top-member-goals').innerHTML = '';
    return;
  }
  const goal = teamGoalOf(rm);
  textEl.textContent = goal || 'まだ全体目標がありません。「編集」から部の目標を書きましょう。';
  textEl.classList.toggle('is-empty', !goal);
  $('top-member-goals').innerHTML = memberGoalsHtml(rm, memberList());
}

function setTopGoalEditing(on) {
  $('top-goal-form').hidden = !on;
  $('top-goal-text').hidden = on;
  $('top-goal-edit').hidden = on;
  $('top-goal-status').hidden = true;
}

$('top-goal-edit').addEventListener('click', async () => {
  let rm = {};
  try { rm = await store.readRoadmap(); } catch { /* 空から書き始める */ }
  $('top-goal-input').value = teamGoalOf(rm);
  setTopGoalEditing(true);
  $('top-goal-input').focus();
});
$('top-goal-cancel').addEventListener('click', () => setTopGoalEditing(false));
$('top-goal-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('top-goal-save');
  btn.disabled = true;
  try {
    // 保存直前に読み直して、部員のロードマップ(別画面での変更)を上書きしない
    const rm = await store.readRoadmap();
    await store.writeRoadmap(setTeamGoal(rm, $('top-goal-input').value));
    setTopGoalEditing(false);
    await renderTopGoals();
  } catch (err) {
    const st = $('top-goal-status');
    st.textContent = `保存に失敗しました: ${err.message}`;
    st.hidden = false;
  } finally {
    btn.disabled = false;
  }
});

$('top-screen').addEventListener('click', (e) => {
  const nav = e.target.closest('[data-home-nav]');
  if (nav) { NAV_ACTIONS[nav.dataset.homeNav]?.(); return; }
  const btn = e.target.closest('[data-home-action]');
  if (!btn) return;
  const action = btn.dataset.homeAction;
  if (action === 'practices') showHome();
  else if (action === 'open' && topRecent) openPractice(topRecent.id, topRecent.name);
  else if (action === 'summary' && topRecent?.daySummary) openDaySummary(topRecent.daySummary, { fromHome: topRecent });
});

// ================= 練習データ(カード型ランチャー) =================

// 画面(view)は body の view-* クラスで排他切替。遷移時は必ず全 view を外してから付与する。
const ALL_VIEWS = ['view-landing', 'view-top', 'view-home', 'view-dashboard', 'view-progress', 'view-roadmap', 'view-study'];
function clearViews() {
  // プロ動画の画面を離れるときは再生を止めて blob URL を解放する。
  if (document.body.classList.contains('view-study')) studyView?.leave();
  for (const c of ALL_VIEWS) document.body.classList.remove(c);
}

// ===== 画面のアドレス(src/routes.js)=====
// 画面を切り替えたら、アドレスをその画面のもの(/home・/practices・/practice?id=… など)にする(履歴に積む)。
// 戻る・進む・再読み込み・アドレスの直接指定では、アドレスから画面を開く(routeToLocation)。
// このときアドレスは既に画面と一致しているので、syncUrl は履歴を積まない。
let currentView = null; // 'top' | 'home' | 'track' | 'dashboard' | 'progress' | 'roadmap' | 'study'(ランディング中は null)
let urlReplace = false; // アドレスから開いている間は、別の画面に変わっても履歴を積まずに置き換える(戻るで抜けられなくしない)
function syncUrl({ replace = urlReplace } = {}) {
  const path = pathFor(currentView, { id: currentView === 'track' ? state.currentProjectId : null });
  if (!path || location.pathname + location.search === path) return;
  if (replace) history.replaceState(null, '', path); else history.pushState(null, '', path);
}
function setView(view) { currentView = view; syncUrl(); }
// fn の同期部分(画面の切り替え・setView)の間だけ置き換えにする。
function viaUrl(fn) { urlReplace = true; try { return fn(); } finally { urlReplace = false; } }

// アドレスから画面を開く。/ と知らないアドレスはホーム(アドレスも /home に置き換える)。
// 練習を開けなかった(無い・読めない・破棄の確認で取りやめた)ときは今の画面のアドレスへ戻す。
async function routeToLocation() {
  const r = routeFromLocation(location.pathname, location.search);
  if (!r) { viaUrl(showTop); return; }
  if (r.view === 'track') {
    if (!r.id || r.id === state.currentProjectId) { viaUrl(showTrack); return; }
    let name = r.id; // 保存したときの表示用の名前。一覧(軽い)から引く
    try { name = (await store.listProjects()).find((p) => p.id === r.id)?.name ?? r.id; } catch { /* id のまま */ }
    if (await loadPractice(r.id, name)) viaUrl(showTrack);
    else if (currentView) syncUrl({ replace: true });
    else viaUrl(showHome);
    return;
  }
  const show = {
    top: showTop, home: showHome, dashboard: showDashboard, progress: showProgress, roadmap: showRoadmap, study: showStudy,
  }[r.view];
  viaUrl(() => show());
}
window.addEventListener('popstate', () => { if (currentView) routeToLocation(); }); // ランディング中(未ログイン)は何もしない

function showLanding() { clearViews(); currentView = null; document.body.classList.add('view-landing'); setActiveNav(null); }
function showTop() { clearViews(); setView('top'); document.body.classList.add('view-top'); setActiveNav('top'); renderTop(); }
function showHome() { clearViews(); setView('home'); document.body.classList.add('view-home'); setActiveNav('home'); renderHome(); }
async function showDashboard() {
  clearViews();
  setView('dashboard');
  document.body.classList.add('view-dashboard');
  setActiveNav('dashboard');
  await dashboard.render();
}
// 組織に所属していない個人アカウント(/api/session の noOrg)。進捗管理・ロードマップは読み込まずに案内だけを出す。
let noOrgAccount = false;
async function showProgress() {
  clearViews();
  setView('progress');
  document.body.classList.add('view-progress');
  setActiveNav('progress');
  document.body.classList.toggle('no-org', noOrgAccount);
  if (noOrgAccount) return;
  await progress.render();
}
// member を渡すと、その部員を選択して編集画面を開く(進捗画面の導線用)。
async function showRoadmap(member) {
  if (noOrgAccount) return showProgress();
  // ロードマップは自己完結データ(目標/段階)。永続化は API(store)。
  clearViews();
  setView('roadmap');
  document.body.classList.add('view-roadmap');
  setActiveNav('progress');
  await roadmap.render(typeof member === 'string' ? member : undefined);
}
// プロ動画の勉強ページ(③。src/studyview.js)。初めて開いたときに作る。
// 動画ルートは練習画面と共用(この画面で選び直した・許可したら練習画面のボタンも合わせる)。
let studyView = null;
async function showStudy() {
  clearViews();
  setView('study');
  document.body.classList.add('view-study');
  setActiveNav('study');
  studyView ||= createStudyView({
    getRoot: () => videoRoot,
    onRootChanged: (dir, permission) => {
      videoRoot = dir;
      videoRootPermission = permission;
      setVideoRootBtn('idle');
    },
  });
  await studyView.render();
}
function showTrack() {
  clearViews();
  setView('track');
  setActiveNav('home');
  // ホーム中は stage が display:none だった → canvas バッファを再計算しないと潰れる
  resizeCanvas(); refitTransform(); draw();
}

// 現在の作業内容を空にする(新規練習用)。blob URL は解放。
function resetState() {
  closeVideoPanel();
  for (const v of state.videos) if (v.url) URL.revokeObjectURL(v.url);
  state.tracks = []; state.events = []; state.marks = []; state.pins = [];
  state.videos = []; state.reflections = []; state.lockedReflections = new Set();
  clearDayMedia();
  autoLinkGen++;
  knownVideoKeys.clear();
  state.crop = { start: 0, end: 0 };
  state.practiceDate = null;
  state.daySummary = null;
  state.daySummarySaved = false;
  state.basemap = null; // 新規練習では背景地図もクリア(次の初回取込で再取得)
  state.currentProjectId = null;
  state.currentProjectName = null;
  videoComments.clear();
  saveReflections(state.reflections);
  recomputeView(); renderSidebar(); draw();
}

function startNewPractice() {
  if (state.tracks.length && !window.confirm('現在の内容を破棄して新規練習を始めますか？')) return;
  resetState();
  showTrack();
}

async function openPractice(id, name) {
  if (await loadPractice(id, name)) showTrack();
}

// カードの中身(ラベル＋要約 or 読込中プレースホルダ)を描画。
function renderCard(card, item, summary) {
  // タイトルは練習日(要約のトラッキング日)を優先。未読込中はファイル名ラベルを仮表示。
  const title = summary?.label || item.label;
  const meta = summary
    ? `<div class="hc-meta"><span>トラック${summary.trackCount}</span>`
      + `<span>反省${summary.reflectionCount}</span>`
      + `<span>動画${summary.videoCount}</span></div>`
      + (summary.wind ? `<div class="hc-wind">${icon('wind')} ${escapeHtml(summary.wind)}</div>` : '')
    : '<div class="hc-meta">読込中…</div>';
  card.innerHTML = `<div class="hc-title">${icon('navigation')}${escapeHtml(title)}</div>${meta}`;
}

async function renderHome() {
  const grid = $('home-cards');
  const folderEl = $('home-folder');
  folderEl.innerHTML = '';
  // 動画フォルダ選択ボタン。動画走査専用(JSON保存には不要)。
  const pick = document.createElement('button');
  pick.className = 'btn';
  pick.innerHTML = projectDir
    ? `${icon('folder')} ${escapeHtml(projectDir.name)}（動画フォルダ・変更）`
    : `${icon('folder')} 動画フォルダを選択（任意）`;
  pick.title = projectDir ? '動画フォルダを変更する' : '動画フォルダ取込に使うフォルダを選ぶ（任意）';
  pick.addEventListener('click', async () => { if (await chooseProjectDir()) renderHome(); });
  folderEl.appendChild(pick);

  grid.innerHTML = '';
  // サーバーから要約一覧を取得してカードを描画(全件ダウンロード不要)。
  let items;
  try {
    items = await store.listSummaries();
  } catch (e) {
    const err = document.createElement('div');
    err.id = 'home-empty';
    err.textContent = `練習一覧の取得に失敗しました: ${e.message}`;
    grid.appendChild(err);
    return;
  }
  if (!items.length) {
    const empty = document.createElement('div');
    empty.id = 'home-empty';
    empty.textContent = '保存済みの練習がありません。GPS を読み込んで保存ボタンで保存できます。';
    grid.appendChild(empty);
    return;
  }
  for (const it of items) {
    const wrap = document.createElement('div');
    wrap.className = 'home-card-wrap';
    const card = document.createElement('button');
    card.className = 'home-card';
    renderCard(card, it, it);
    card.addEventListener('click', () => openPractice(it.id, it.name));
    // 角の赤バツ削除。カードを開かないよう伝播を止める。
    // 編集モードは廃止済み(applyEditableState)なので常に押せる。消してよいかはサーバーが判定する(見えない中身がある器は 403)。
    const del = document.createElement('button');
    del.className = 'home-card-del writes-json';
    del.textContent = '×';
    del.title = '削除';
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      const label = it.label || it.name;
      if (!window.confirm(`練習「${label}」を削除しますか？この操作は元に戻せません。`)) return;
      try {
        await store.deleteProject(it.id);
        // 開いている練習を消したら、次の保存は新規として作り直す(消えた ID に上書きしない)。
        if (state.currentProjectId === it.id) {
          state.currentProjectId = null; state.currentProjectName = null;
          videoComments.clear(); // 消した練習のコメントを出さない(開いている動画には「保存すると…」を出す)
          if (currentVideo) showVideoComments(currentVideo);
        }
        invalidateProjectEntriesCache();
        renderHome();
      } catch (err) {
        // 一覧では状態表示(#status)が隠れているので、ダイアログで知らせる。
        window.alert(err.status === 403
          ? `練習「${label}」は削除できません。消せるのは、中身がすべて自分で作ったものの練習だけです。`
          : `練習「${label}」の削除に失敗しました: ${err.message}`);
      }
    });
    wrap.appendChild(card);
    if (it.canDelete !== false) wrap.appendChild(del); // 全部自分が作った練習だけ消せる(サーバが判定)
    // 保存済みサマリがある練習だけ「サマリ」を出す。本体を読まずにモーダルを開く。
    // 一覧APIで検証済みだが、表示側は形を前提にするのでここでも確かめる。
    if (isDaySummaryShape(it.daySummary)) {
      const dsBtn = document.createElement('button');
      dsBtn.className = 'home-card-ds';
      dsBtn.innerHTML = `${icon('bar-chart-2')} サマリ`;
      dsBtn.title = '今日の練習サマリを開く';
      dsBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openDaySummary(it.daySummary, { fromHome: it });
      });
      wrap.appendChild(dsBtn);
    }
    grid.appendChild(wrap);
  }
}

// 取込ボタンの状態表示。state: idle|loading|success|error。
// loading 以外は詳細を status にも出す。成功/失敗は数秒後に待機へ戻す。
const FOLDER_BTN_IDLE = ['folder', '動画フォルダ取込'];
let folderBtnTimer = null;
// label は [アイコン名, 文字]。
function setFolderBtn(stateName, [iconName, text]) {
  const btn = $('folder-import');
  btn.innerHTML = `${icon(iconName)} ${escapeHtml(text)}`;
  btn.className = stateName === 'idle' ? 'btn' : `btn btn-${stateName}`;
  btn.disabled = stateName === 'loading';
  if (folderBtnTimer) { clearTimeout(folderBtnTimer); folderBtnTimer = null; }
  if (stateName === 'success' || stateName === 'error') {
    folderBtnTimer = setTimeout(() => setFolderBtn('idle', FOLDER_BTN_IDLE), 4000);
  }
}

// フォルダ走査の結果(planFolderImport)を画面へ反映する。返り値 { relinked: 再リンク本数, added: 足した動画 }。
function applyFolderImport({ relink, add }) {
  for (const { video, file } of relink) {
    video.url = URL.createObjectURL(file);
    video.fileSig = fileSignature(file);
    if (video.durationMs == null) loadVideoDuration(video);
  }
  const added = add.map((m) => placeVideo(m.file, m.t, m.durationMs, null));
  if (relink.length || added.length) { draw(); renderSidebar(); }
  return { relinked: relink.length, added };
}

// 新しく足した動画を練習データへ追記保存する(練習全体の PUT は使わない)。応答の一覧で画面をそろえる。
// 練習がまだサーバーに無ければ呼ばない(「保存」の全体保存で一緒に保存される)。
// 返り値: ステータスに添える文言(問題なければ '')。gen が変わっていれば(練習を切り替えた)応答を捨てる。
async function appendVideosToPractice(added, gen = autoLinkGen) {
  const id = state.currentProjectId;
  if (!added.length || !id) return '';
  try {
    const res = await store.appendProjectVideos(id, added.map(normalizeVideoEntry));
    if (gen !== autoLinkGen || state.currentProjectId !== id) return '';
    if (mergeRemoteVideos(res.videos)) { draw(); renderSidebar(); }
    return '';
  } catch (e) {
    if (gen !== autoLinkGen) return '';
    if (e?.status === 401 || e?.status === 403) return '（閲覧のみのため練習データには保存していません）';
    return `（練習データへの保存に失敗: ${e.message}）`;
  }
}

// 同期フォルダ(Drive for Desktop 等)から GPS 範囲内の動画を自動取込。
async function importFromVideoFolder() {
  if (!firstVisibleTrack()) {
    setFolderBtn('error', ['alert-triangle', '先にGPSを読込']);
    statusEl.textContent = '先にGPS軌跡を読み込んでください'; return;
  }
  if (!window.showDirectoryPicker) {
    setFolderBtn('error', ['alert-triangle', '非対応ブラウザ']);
    statusEl.textContent = 'このブラウザは非対応です（Chrome/Edge で開いてください）'; return;
  }
  let dir;
  // startIn で反省データフォルダから開く(前回選んだ保存フォルダを優先)
  try { dir = await window.showDirectoryPicker({ startIn: projectDir || 'documents' }); } catch { return; } // キャンセルは何もしない
  const gen = autoLinkGen;
  setFolderBtn('loading', ['loader', '走査中…']);
  statusEl.textContent = '動画フォルダを走査中…';
  const range = globalRange(state.tracks, 'absolute');
  let res;
  try { res = await scanFolderVideos(dir, range); } catch (e) {
    setFolderBtn('error', ['alert-triangle', '失敗']);
    statusEl.textContent = `フォルダ走査に失敗: ${e.message}`; return;
  }
  if (gen !== autoLinkGen) { setFolderBtn('idle', FOLDER_BTN_IDLE); return; } // 走査中に練習を切り替えた
  // 読込済みで未リンクの動画を、フォルダ内の同名ファイルで再リンクし、新しい動画を足す
  const { relinked, added } = applyFolderImport(planFolderImport({ stateVideos: state.videos, entries: res.entries, matched: res.matched }));
  setFolderBtn('success', ['check-circle', `${res.matched.length}本取込`]);
  statusEl.textContent = `${res.scanned}本中${res.matched.length}本を取込`
    + `（スキップ${res.skipped}本: 時刻不明${res.noTime ?? 0} / 範囲外${res.outOfRange ?? 0}）`
    + (relinked ? `（再リンク${relinked}本）` : '');
  // 診断: スキップ動画の理由・抽出時刻を出す(GPS範囲と突き合わせて原因切り分け)
  if (res.skippedInfo?.length) {
    console.log('[SailViz] スキップ動画:', res.skippedInfo);
    console.log('[SailViz] GPS範囲(絶対ms):', range,
      new Date(range.start).toLocaleString('ja-JP'), '〜', new Date(range.end).toLocaleString('ja-JP'));
  }
  const note = await appendVideosToPractice(added, gen);
  if (note) statusEl.textContent += note;
}

// ===== 動画フォルダ(練習動画ルート)からの自動取込 =====
// ルートを1回選べば、練習を開いたとき・GPS を読み込んだときに <ルート>/<年>練習/<月日> の動画を取り込む。
// 自動では queryPermission だけ(ダイアログを出さない)。許可・選択はボタンのクリックからだけ。
let videoRoot = null;             // 記憶した動画ルートのハンドル(起動時に IndexedDB から読む)
let videoRootPermission = 'prompt';
let videoRootBtnTimer = null;
let videoRootBtnGen = 0;          // ボタンの表示を最後に変えたときの自動取込の世代

function videoRootIdle() {
  return videoRootButtonState({
    supported: videoRootSupported(), hasHandle: !!videoRoot, permission: videoRootPermission, name: videoRoot?.name,
  });
}

// 動画フォルダボタンの表示。stateName: idle|loading|success|error。成功/失敗は4秒後に待機表示へ戻す。
function setVideoRootBtn(stateName, label) {
  const btn = $('video-root');
  if (!btn) return;
  videoRootBtnGen = autoLinkGen;
  const [iconName, text] = stateName === 'idle' ? ['folder', videoRootIdle().label] : label;
  btn.innerHTML = `${icon(iconName)} ${escapeHtml(text)}`;
  btn.className = stateName === 'idle' ? 'btn' : `btn btn-${stateName}`;
  btn.disabled = stateName === 'loading';
  if (videoRootBtnTimer) { clearTimeout(videoRootBtnTimer); videoRootBtnTimer = null; }
  if (stateName === 'success' || stateName === 'error') {
    videoRootBtnTimer = setTimeout(() => setVideoRootBtn('idle'), 4000);
  }
}

// 世代が古くなった走査の完了時。ボタンの表示には触れない(新しい練習の表示を上書きしない)。
// ただし、その後だれもボタンを変えておらず古い「走査中…」のまま残っているときだけ待機表示に戻す(押せないままにしない)。
function releaseStaleVideoRootBtn(gen) {
  if (videoRootBtnGen === gen) setVideoRootBtn('idle');
}

// 練習日の動画フォルダを走査して取り込む。userInitiated はボタンのクリックから(結果をすべて表示する)。
// 自動のときは、未設定・要許可はボタンの表示だけ変え、ステータス行(練習の読込結果)は上書きしない。
// 自動の経路ではファイル名をコンソールに出さない。
async function autoLinkPracticeVideos({ userInitiated = false } = {}) {
  const gen = autoLinkGen;
  const fail = (text) => {
    setVideoRootBtn('error', ['alert-triangle', text]);
    statusEl.textContent = text;
  };
  if (!firstVisibleTrack()) { if (userInitiated) fail('先にGPSを読込'); return; }
  if (!videoRootSupported()) { if (userInitiated) fail('このブラウザは非対応です（Chrome/Edge で開いてください）'); return; }
  if (!videoRoot) { setVideoRootBtn('idle'); if (userInitiated) fail('動画フォルダ未設定'); return; }
  videoRootPermission = await queryVideoRootPermission(videoRoot);
  if (videoRootPermission !== 'granted') {
    setVideoRootBtn('idle');
    if (userInitiated) fail(videoRootPermission === 'denied' ? '動画フォルダを選び直してください' : '動画フォルダを許可');
    return;
  }
  if (gen !== autoLinkGen) return;

  const range = globalRange(state.tracks, 'absolute');
  // 軌跡の時刻が不明で練習日時も無ければ、どの日のフォルダか決められない(自動では何も出さない)。
  if (!(range.end > range.start) && state.practiceDate == null) {
    if (userInitiated) fail('GPS の時刻が不明です');
    return;
  }
  const ymd = jstYmd(state.practiceDate ?? range.start);
  if (!ymd) return;
  setVideoRootBtn('loading', ['loader', '走査中…']);
  let found;
  const matched = [];
  const entries = [];
  try {
    found = await findPracticeDayFolders(videoRoot, ymd);
    for (const dir of found.dayDirs) {
      const res = await scanFolderVideos(dir, range);
      matched.push(...res.matched);
      entries.push(...res.entries);
    }
  } catch (e) {
    if (gen !== autoLinkGen) { releaseStaleVideoRootBtn(gen); return; }
    fail(`動画フォルダの走査に失敗: ${e.message}`); return;
  }
  if (gen !== autoLinkGen) { releaseStaleVideoRootBtn(gen); return; } // 走査中に練習を切り替えた(古い結果は捨てる)
  if (found.status === 'noYear') { fail(`${ymd.year}練習 フォルダが見つかりません`); return; }
  if (found.status === 'noDay') { fail(`${ymd.month}/${ymd.day} のフォルダが見つかりません`); return; }

  const { relinked, added } = applyFolderImport(planFolderImport({ stateVideos: state.videos, entries, matched }));
  const text = `${added.length}本取込` + (relinked ? `（再リンク${relinked}本）` : '');
  setVideoRootBtn('success', ['check-circle', text]);
  statusEl.textContent = `動画フォルダ ${ymd.month}/${ymd.day}: ${text}`;
  const note = await appendVideosToPractice(added, gen);
  if (note) statusEl.textContent += note;
}

// ボタンのクリック: 未設定ならフォルダを選ぶ、要許可なら許可を求める、許可済みならフォルダを選び直す。どれも続けて走査する。
// requestPermission はユーザー操作の直後に呼ぶ必要があるので、クリックの最初に呼ぶ(記憶したハンドルは起動時に読み込み済み)。
async function onVideoRootClick() {
  const { action } = videoRootIdle();
  if (action === 'unsupported') {
    setVideoRootBtn('error', ['alert-triangle', '非対応ブラウザ']);
    statusEl.textContent = 'このブラウザは非対応です（Chrome/Edge で開いてください）'; return;
  }
  if (action === 'grant') {
    videoRootPermission = await requestVideoRootPermission(videoRoot);
    if (videoRootPermission !== 'granted') {
      setVideoRootBtn('error', ['alert-triangle', '許可されませんでした']);
      statusEl.textContent = '動画フォルダの読み取りが許可されませんでした'; return;
    }
  } else {
    const dir = await chooseVideoRoot(videoRoot);
    if (!dir) return; // キャンセル
    videoRoot = dir;
    videoRootPermission = 'granted'; // 選んだフォルダは読み取りが許可されている
  }
  setVideoRootBtn('idle');
  await autoLinkPracticeVideos({ userInitiated: true });
}

// 起動時に記憶した動画ルートを読み、権限を確認してボタンの表示を決める(ダイアログは出さない)。
async function restoreVideoRoot() {
  if (videoRootSupported()) {
    videoRoot = await loadVideoRoot();
    videoRootPermission = videoRoot ? await queryVideoRootPermission(videoRoot) : 'prompt';
  }
  setVideoRootBtn('idle');
}

// 動画の再生時間を <video> のメタから読み、範囲バー用に埋める(mp4以外/パース失敗の保険)。
function loadVideoDuration(v) {
  const probe = document.createElement('video');
  probe.preload = 'metadata';
  probe.onloadedmetadata = () => {
    if (Number.isFinite(probe.duration)) { v.durationMs = probe.duration * 1000; draw(); }
    probe.removeAttribute('src'); probe.load();
  };
  probe.src = v.url;
}

function addTrack(name, header, rows) {
  // 精度フィルタ・外れ値除去で点を除いた時間帯は excludedIntervals に残し、分析で比較区間から差し引く。
  const { points: clean, removed, excludedIntervals } = prepareTrackPoints(header, rows, { accuracyFilter: state.accuracyFilter });
  if (clean.length === 0) { statusEl.textContent = `${name}: 有効点なし`; return; }
  state.tracks.push({
    id: name, name, color: PALETTE[state.tracks.length % PALETTE.length],
    visible: true, points: clean,
    bounds: computeBounds([{ visible: true, points: clean }]),
    tRange: { start: clean[0].t, end: clean[clean.length - 1].t },
    excludedIntervals,
  });
  statusEl.textContent = `${name}: ${clean.length}点 (外れ値${removed}点除外)`;
}

function addTags(header, rows) {
  const evs = parseTags(header, rows);
  state.events.push(...evs);
  statusEl.textContent = `タグ ${evs.length}件 読込`;
}

function renderSidebar() {
  $('ds-open').disabled = !state.tracks.length; // GPS が無ければサマリは開けない
  const tl = $('track-list'); tl.innerHTML = '';
  state.tracks.forEach((tr, i) => {
    const row = document.createElement('div'); row.className = 'track-row';
    row.innerHTML =
      `<input type="checkbox" ${tr.visible ? 'checked' : ''} data-i="${i}" />` +
      `<span class="swatch swatch-btn" style="background:${tr.color}" data-color="${i}" title="クリックで色を変更"></span>` +
      `<span class="track-name" data-i="${i}" title="ダブルクリックで名前を変更">${tr.name}</span>` +
      `<button data-del="${i}">×</button>`;
    tl.appendChild(row);
  });
  tl.querySelectorAll('.track-name').forEach((s) =>
    s.addEventListener('dblclick', (e) => startRenameTrack(+e.target.dataset.i, e.target)));
  tl.querySelectorAll('.swatch-btn').forEach((s) =>
    s.addEventListener('click', (e) => openColorMenu(+e.currentTarget.dataset.color, e.currentTarget)));
  tl.querySelectorAll('input[type=checkbox]').forEach((cb) =>
    cb.addEventListener('change', (e) => {
      state.tracks[+e.target.dataset.i].visible = e.target.checked;
      recomputeView(); draw();
    }));
  tl.querySelectorAll('button[data-del]').forEach((b) =>
    b.addEventListener('click', (e) => {
      state.tracks.splice(+e.target.dataset.del, 1);
      recomputeView(); draw(); renderSidebar();
    }));

  const gl = $('tag-list'); gl.innerHTML = '';
  state.events.forEach((ev) => {
    const row = document.createElement('div'); row.className = 'tag-row';
    row.textContent = `${ev.kind === 'range' ? '▬' : '▲'} ${ev.label || '(無題)'}`;
    gl.appendChild(row);
  });

  const ml = $('mark-list'); ml.innerHTML = '';
  state.marks.forEach((mk, i) => {
    const row = document.createElement('div'); row.className = 'track-row';
    const glyph = mk.shape === 'triangle' ? '▲' : '●';
    row.innerHTML =
      `<span style="color:${mk.color}">${glyph}</span>` +
      `<span>${mk.shape === 'triangle' ? '三角' : '丸'}</span>` +
      `<button data-delmark="${i}">×</button>`;
    ml.appendChild(row);
  });
  ml.querySelectorAll('button[data-delmark]').forEach((b) =>
    b.addEventListener('click', (e) => {
      state.marks.splice(+e.target.dataset.delmark, 1);
      recomputeWindAxis(); draw(); renderSidebar();
    }));

  const vl = $('video-list'); vl.innerHTML = '';
  const shown = displayVideos();
  shown.forEach(({ m, v }, i) => {
    const row = document.createElement('div');
    row.className = v === currentVideo ? 'track-row active' : 'track-row'; // 再生中はオレンジ
    // 旧の動画は ×(delvid は state.videos の番号)。アップロード済みは canDelete のときだけ「動画を削除」(サーバーから消す)。
    row.innerHTML =
      `${icon('play')}<span class="vid-name" data-play="${i}">${escapeHtml(v.name)}</span>` +
      (m.source === 'legacy' ? `<button data-delvid="${state.videos.indexOf(v)}">×</button>` : '') +
      (canDeleteUploaded(m) ? `<button data-deluploaded="${escapeHtml(m.id)}">動画を削除</button>` : '');
    vl.appendChild(row);
  });
  vl.querySelectorAll('span[data-play]').forEach((s) =>
    s.addEventListener('click', (e) => {
      const v = shown[+e.target.dataset.play].v;
      // 反省エディタが開いていれば「クリックで動画をメンション」、そうでなければ再生。
      if (editorOpen) insertVideoMention(v); else openVideoPanel(v);
    }));
  vl.querySelectorAll('button[data-delvid]').forEach((b) =>
    b.addEventListener('click', (e) => deleteVideo(+e.target.dataset.delvid)));
  vl.querySelectorAll('button[data-deluploaded]').forEach((b) =>
    b.addEventListener('click', (e) => deleteUploadedVideo(e.target.dataset.deluploaded)));

  renderReflectionList();
}

// トラック名をインライン編集。span を input に置換し、Enter/blur で確定・Escで取消。
function startRenameTrack(i, spanEl) {
  const tr = state.tracks[i];
  if (!tr) return;
  const input = document.createElement('input');
  input.type = 'text'; input.className = 'rename-input'; input.value = tr.name;
  let done = false;
  const commit = (save) => {
    if (done) return; done = true;
    if (save) { const v = input.value.trim(); if (v) tr.name = v; }
    draw(); renderSidebar(); renderVmgLegend(); // 凡例の艇名を更新(勝者の再計算は不要)
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commit(true);
    else if (e.key === 'Escape') commit(false);
  });
  input.addEventListener('blur', () => commit(true));
  spanEl.replaceWith(input);
  input.focus(); input.select();
}

// 動画を削除。開いている動画ならパネルを閉じ、ObjectURLを解放。
function deleteVideo(index) {
  const v = state.videos[index];
  if (!v) return;
  if (v === currentVideo) closeVideoPanel();
  state.videos.splice(index, 1);
  knownVideoKeys.add(videoKey(v)); // 消した動画は既知のまま(保存の直前にサーバーから戻さない)
  URL.revokeObjectURL(v.url);
  statusEl.textContent = `動画「${v.name}」を削除しました`;
  draw(); renderSidebar();
}

// アップロード済みの動画をサーバーから消す(本人・組織の管理者)。プロジェクトの保存・マージの経路(state.videos)には書き戻さない。
async function deleteUploadedVideo(id) {
  const x = displayVideos().find((d) => d.m.id === id);
  if (!x || !canDeleteUploaded(x.m)) return;
  if (!window.confirm('この動画を削除しますか？ 組織の全員が見られなくなり、元に戻せません。')) return;
  try {
    await apiDeleteVideo(id);
  } catch (e) {
    if (!deleteSucceeded(e)) { statusEl.textContent = `動画を削除できませんでした: ${e.message}`; return; }
    // 404 = もう無い(誰かが先に消した)。画面からは消す。
  }
  deletedUploadIds.add(id);
  if (x.v === currentVideo) closeVideoPanel(); // 再生を止めてパネルを閉じる
  closeTargetChooser();
  uploadedApi = uploadedApi.filter((u) => u.id !== id);
  uploadedPlayables.delete(id);
  statusEl.textContent = `動画「${x.m.name}」を削除しました`;
  draw(); renderSidebar();
}

// --- 入力配線 ---
$('file-input').addEventListener('change', (e) => loadFiles(e.target.files));
$('folder-import').addEventListener('click', importFromVideoFolder);
$('video-root').addEventListener('click', onVideoRootClick);
$('project-save').addEventListener('click', saveProject);

// ================= 編集モード(共有パスワード)ゲート =================
const editModeBtn = $('editModeBtn');
const loginDialog = $('loginDialog');
const loginForm = $('loginForm');
const loginPassword = $('loginPassword');
const loginError = $('loginError');

function applyEditableState() {
  // 編集モードは廃止。閲覧ログインが唯一のゲート(サーバも書き込みを isViewer で許可)。
  // 書き込み要素は常に有効化し、編集モードボタンは隠す。
  // store.unlock/lock 等のコードとダイアログDOMは残置(可逆)。
  editModeBtn.hidden = true;
  document.body.classList.remove('readonly');
  document.querySelectorAll('.writes-json').forEach((el) => {
    el.disabled = false;
    el.removeAttribute('title');
  });
}

editModeBtn.addEventListener('click', async () => {
  if (store.isUnlocked()) { await store.lock(); applyEditableState(); return; }
  loginError.hidden = true; loginPassword.value = ''; loginDialog.showModal();
});

loginForm.addEventListener('submit', async (e) => {
  if (e.submitter && e.submitter.value !== 'ok') return;
  e.preventDefault();
  const ok = await store.unlock(loginPassword.value);
  if (ok) { loginDialog.close(); applyEditableState(); }
  else { loginError.hidden = false; }
});

// 閲覧者向け周知バナー: 個人データ(氏名・反省・GPS)を表示する旨を初回のみ通知。
// 「閉じる」で localStorage に記憶し以後は出さない(この端末のブラウザ内のみ)。
const NOTICE_KEY = 'sailviz.noticeDismissed.v1';
(function initNoticeBanner() {
  const banner = document.getElementById('notice-banner');
  const close = document.getElementById('notice-close');
  if (!banner || !close) return;
  let dismissed = false;
  try { dismissed = globalThis.localStorage?.getItem(NOTICE_KEY) === '1'; } catch { /* noop */ }
  if (!dismissed) banner.hidden = false;
  close.addEventListener('click', () => {
    banner.hidden = true;
    try { globalThis.localStorage?.setItem(NOTICE_KEY, '1'); } catch { /* noop */ }
  });
})();

// アイコンのスプライトを1度だけ読み、ページに埋め込む。以後のアイコンはページ内の参照にする
// (ファイルの参照のままだと再描画のたびに取りに行き、休止中のサーバーを起こして表示が遅れる)。
// 読めなければファイルの参照のまま(見た目は同じ)。
(async () => {
  try {
    const res = await fetch(SPRITE_URL);
    if (!res.ok) return;
    document.body.insertAdjacentHTML('afterbegin', inlineSpriteMarkup(await res.text()));
    setInlineSprite(true);
    for (const u of document.querySelectorAll(`use[href^="${SPRITE_URL}#"]`)) {
      u.setAttribute('href', iconHref(u.getAttribute('href').slice(SPRITE_URL.length + 1)));
    }
  } catch { /* ファイルの参照のまま */ }
})();

// ログイン後はアドレスの画面から入る(/ ならホーム)。未ログインで開いたアドレスもログイン後にここで開く。
function enterApp() { routeToLocation(); }

// 起動時: 編集認証・動画フォルダ復元のあと、閲覧セッションを確認して
// ログイン済ならアプリ、未ログインならランディング(公開LP)を表示。
(async () => {
  try { await store.refreshAuth(); } catch { /* 認証取得失敗は無視(未ログイン扱い) */ }
  applyEditableState();
  try {
    const h = await loadDirHandle();
    if (h && await ensurePermission(h)) { projectDir = h; }
  } catch { /* 復元失敗は無視 */ }
  try { await restoreVideoRoot(); } catch { /* 復元失敗は無視(ボタンは未設定の表示) */ }
  let sess = { loggedIn: false };
  try { sess = await store.session(); } catch { /* 未ログイン扱い */ }
  noOrgAccount = sess.noOrg === true;
  // アカウントでログインしていれば、表示中の組織を所属から決める(覚えている ID が外れていれば先頭)。
  // 未ログイン(401)・共有ログイン・ファイル版(503)は何もしない=ヘッダー無しのまま。
  try {
    const me = await store.me();
    if (me) renderAccountOrg((me.orgs || []).find((o) => o?.id === resolveActiveOrg(me.orgs)));
  } catch { /* 取れなくても今のまま動く */ }
  // このページの組織をここで固定する(以後の読み書きはすべてこの組織。別タブ等で変わったら読み込み直す)。
  // me が取れなかったときも覚えている組織で固定する(ヘッダー無しで送って所属の先頭へ書かない)。
  lockActiveOrg(getActiveOrgId());
  if (noOrgAccount) renderNoOrgAccount();
  // 反省・議事録・進捗のメンバー候補(サーバーが読み書きの主体と同じ判定で決める。取れなければ空のまま)
  if (sess.loggedIn) await loadMemberRoster();
  if (sess.loggedIn) enterApp(); else showLanding();
})();

// ===== サイドバー(ログイン後の共通ナビ) =====
// アカウント欄を表示中の組織の名前・アバターにする。組織が無い(共有ログイン・ファイル版)ときは index.html の既定表示のまま。
function renderAccountOrg(org) {
  if (!org) return;
  const { initial, background } = orgAvatar(org);
  const avatar = document.querySelector('#sb-account .account-avatar');
  avatar.textContent = initial;
  avatar.style.background = background;
  document.querySelector('#sb-account .sb-account-name').textContent = org.name;
  $('sb-account').title = org.name;
}
// 組織に所属していない個人アカウント: 既定表示(共有ログインの組織名)を出さず「組織未所属」にする。
const SB_ACCOUNT_DEFAULT = (() => {
  const b = document.getElementById('sb-account');
  const a = b.querySelector('.account-avatar');
  return { initial: a.textContent, background: a.style.background, name: b.querySelector('.sb-account-name').textContent, title: b.title };
})();
function renderNoOrgAccount() {
  const avatar = document.querySelector('#sb-account .account-avatar');
  avatar.textContent = '?';
  avatar.style.background = '#9aa0a6';
  document.querySelector('#sb-account .sb-account-name').textContent = '組織未所属';
  $('sb-account').title = '組織未所属';
}
// 既定表示(index.html のまま)へ戻す。
function resetAccountOrg() {
  const avatar = document.querySelector('#sb-account .account-avatar');
  avatar.textContent = SB_ACCOUNT_DEFAULT.initial;
  avatar.style.background = SB_ACCOUNT_DEFAULT.background;
  document.querySelector('#sb-account .sb-account-name').textContent = SB_ACCOUNT_DEFAULT.name;
  $('sb-account').title = SB_ACCOUNT_DEFAULT.title;
}
async function doLogout() {
  try { await store.logout(); } catch { /* 失敗しても画面は戻す */ }
  setMemberRoster(null); // 前の人の名簿を次のログインに残さない
  showLanding();
  history.replaceState(null, '', '/'); // 次にログインした人を前の人の画面へ連れて行かない
}
const NAV_ACTIONS = {
  top: showTop,
  home: showHome,
  dashboard: showDashboard,
  progress: showProgress,
  study: showStudy,
};
// 現在地をサイドバーでハイライト。top/home/dashboard/progress/study のみ対象。
const sbItems = [...document.querySelectorAll('.sb-item')];
function setActiveNav(view) {
  for (const el of sbItems) el.classList.toggle('active', el.dataset.nav === view);
}
document.querySelector('.sb-nav').addEventListener('click', (e) => {
  const target = e.target.closest('[data-nav]');
  if (!target) return;
  NAV_ACTIONS[target.dataset.nav]?.();
});

// サイドバー折りたたみ(状態は localStorage に保持)。
const SIDEBAR_KEY = 'sailviz_sidebar_collapsed';
try {
  if (globalThis.localStorage?.getItem(SIDEBAR_KEY) === '1') document.body.classList.add('sidebar-collapsed');
} catch { /* noop */ }
$('sb-collapse').addEventListener('click', () => {
  const collapsed = document.body.classList.toggle('sidebar-collapsed');
  try { globalThis.localStorage?.setItem(SIDEBAR_KEY, collapsed ? '1' : '0'); } catch { /* noop */ }
});

// VMGネオン・勝率の凡例の折りたたみ。マップ右端(動画を開いているときは動画の左端)の縦タブで開閉し、
// 状態は localStorage に保持(この端末のブラウザ内のみ)。
const VMG_LEGEND_KEY = 'sailviz_vmg_legend_collapsed';
function setVmgLegendCollapsed(collapsed) {
  $('vmg-dock').classList.toggle('collapsed', collapsed);
  const tab = $('vmg-tab');
  tab.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  tab.title = collapsed ? 'VMGネオン・勝率を開く' : 'VMGネオン・勝率を閉じる';
  tab.querySelector('.vt-arrow').innerHTML = icon(collapsed ? 'chevron-left' : 'chevron-right');
  placeSpeedPanelDefault();
}
try {
  setVmgLegendCollapsed(globalThis.localStorage?.getItem(VMG_LEGEND_KEY) === '1');
} catch { /* noop */ }
// タック top3 の行: そのタックの3秒前へシーク(軸時刻へ変換。範囲外はクロップ端に寄る)。
$('vmg-legend').addEventListener('click', (e) => {
  const row = e.target.closest('.vl-tack-row');
  if (!row) return;
  const tr = state.tracks[+row.dataset.track];
  const t = +row.dataset.seek - 3000;
  playback.seek(state.mode === 'elapsed' ? t - (tr?.tRange?.start ?? 0) : t);
});
$('vmg-tab').addEventListener('click', () => {
  const collapsed = !$('vmg-dock').classList.contains('collapsed');
  setVmgLegendCollapsed(collapsed);
  try { globalThis.localStorage?.setItem(VMG_LEGEND_KEY, collapsed ? '1' : '0'); } catch { /* noop */ }
});

// ===== アカウントメニュー(サイドバー下部) =====
const accountBtn = $('sb-account');
const accountMenu = $('account-menu');
function closeAccountMenu() {
  accountMenu.classList.add('hidden');
  accountBtn.setAttribute('aria-expanded', 'false');
}
accountBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const willOpen = accountMenu.classList.contains('hidden');
  accountMenu.classList.toggle('hidden', !willOpen);
  accountBtn.setAttribute('aria-expanded', String(willOpen));
});
$('account-logout').addEventListener('click', () => { closeAccountMenu(); doLogout(); });

// メニュー外クリック / Esc でアカウントメニューを閉じる。
document.addEventListener('click', (e) => {
  if (!accountMenu.classList.contains('hidden')
      && !accountMenu.contains(e.target) && !accountBtn.contains(e.target)) {
    closeAccountMenu();
  }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAccountMenu(); });

// ===== 閲覧ログイン / 登録(問い合わせ) =====
const viewLoginDialog = $('viewLoginDialog');
const viewLoginForm = $('viewLoginForm');
const viewLoginUser = $('viewLoginUser');
const viewLoginUserList = $('viewLoginUserList');
const viewLoginPassword = $('viewLoginPassword');
const viewLoginError = $('viewLoginError');
const contactDialog = $('contactDialog');
// セッションから候補ユーザー名を取得し datalist に反映(選択＋入力絞り込み用)。
// 失敗時は候補なし(手入力は従来どおり可能)。DOM API で組み立て、値は自動エスケープ。
async function populateUserOptions() {
  try {
    const s = await store.session();
    const users = Array.isArray(s.users) ? s.users : [];
    viewLoginUserList.replaceChildren(...users.map((u) => {
      const o = document.createElement('option');
      o.value = u;
      return o;
    }));
  } catch { /* 候補取得失敗は無視 */ }
}
function openViewLogin() {
  viewLoginError.hidden = true;
  viewLoginForm.reset();
  populateUserOptions();
  viewLoginDialog.showModal();
  viewLoginUser.focus();
}
function openContact() { contactDialog.showModal(); }
viewLoginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  viewLoginError.hidden = true;
  const r = await store.loginAny(viewLoginUser.value.trim(), viewLoginPassword.value);
  // アカウントでログインしたら読み込み直す(所属組織・名簿・組織未所属の判定を起動時の手順で決め直す)。
  if (r.ok && r.kind === 'account') { location.reload(); return; }
  if (r.ok) { // 共有ログインは組織(芝浦)のメンバー
    if (noOrgAccount) resetAccountOrg();
    noOrgAccount = false;
    await loadMemberRoster(); // Web は名簿を内蔵しないので、読み込んでから入る
    viewLoginDialog.close();
    enterApp();
  } else { viewLoginError.textContent = r.error || 'ログインに失敗しました'; viewLoginError.hidden = false; }
});
$('viewLoginCancel').addEventListener('click', () => viewLoginDialog.close());
// ランディング上のログイン/登録トリガ(ヘッダー・ヒーロー・CTAをまとめて委譲)。
$('landing-screen').addEventListener('click', (e) => {
  if (e.target.closest('#landing-login, [data-lp-login]')) openViewLogin();
  else if (e.target.closest('#landing-register, [data-lp-register]')) openContact();
});

$('app-title').addEventListener('click', showTop); // タイトルクリックでホームへ
$('sb-home-logo').addEventListener('click', showTop); // サイドバーのアイコンでホームへ
// ロードマップ編集への導線は進捗画面のロードマップ表示の下に集約(onEditRoadmap)。
$('roadmap-home-link').addEventListener('click', showProgress);
$('home-new').addEventListener('click', startNewPractice);

function setPlayBtn(playing) {
  const btn = $('play-btn');
  btn.innerHTML = icon(playing ? 'pause' : 'play');
  btn.title = playing ? '一時停止' : '再生';
  btn.setAttribute('aria-label', btn.title);
}
$('play-btn').addEventListener('click', () => {
  playback.toggle();
  setPlayBtn(playback.isPlaying());
});
$('speed-select').addEventListener('change', (e) => playback.setSpeed(+e.target.value));
$('align-mode').addEventListener('change', (e) => { state.mode = e.target.value; recomputeView(); draw(); });
$('accuracy-filter').addEventListener('change', (e) => {
  state.accuracyFilter = e.target.checked;
  statusEl.textContent = '精度フィルタ変更は次回読込から反映されます';
});

const dz = $('drop-zone');
const stage = $('stage');
['dragover', 'dragenter'].forEach((ev) => stage.addEventListener(ev, (e) => {
  e.preventDefault(); dz.classList.add('dragover');
}));
['dragleave', 'drop'].forEach((ev) => stage.addEventListener(ev, (e) => {
  e.preventDefault(); dz.classList.remove('dragover');
}));
stage.addEventListener('drop', (e) => { if (e.dataTransfer?.files?.length) loadFiles(e.dataTransfer.files); });

// pan/zoom + 軌跡クリックで区間選択(ドラッグはpan、単クリックは区間選択)
let dragging = null;
mapCanvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return; // 左ドラッグのみpan(右クリックはマークメニュー用)
  dragging = { x: e.offsetX, y: e.offsetY, ox: e.offsetX, oy: e.offsetY, moved: false };
});
mapCanvas.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  if (Math.abs(e.offsetX - dragging.ox) + Math.abs(e.offsetY - dragging.oy) > 4) dragging.moved = true;
  state.transform = pan(state.transform, e.offsetX - dragging.x, e.offsetY - dragging.y);
  dragging.x = e.offsetX; dragging.y = e.offsetY;
  draw();
});
window.addEventListener('pointerup', () => {
  if (dragging && !dragging.moved) handleMapClick(dragging.ox, dragging.oy);
  dragging = null;
});
mapCanvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
  state.transform = zoomAt(state.transform, e.offsetX, e.offsetY, factor);
  draw();
}, { passive: false });

// マップ回転コントロール(0–360°)。表示のみ・保存しない。
// 数字は「画面の上に来ている方位」= 上向き方位。風軸↑と同じ基準にして、
// トグルしても数字が入れ替わらないようにする(上向き方位 B ⟺ mapRot = -B)。
function setMapRotationDeg(deg) {
  const d = ((deg % 360) + 360) % 360;
  mapRot = (-d * Math.PI) / 180; // 上向き方位dを真上に持ってくる回転
  state.transform.rot = mapRot;
  $('rotate-slider').value = String(d);
  $('rotate-label').textContent = `${d}°`;
  draw();
}
$('rotate-slider').addEventListener('input', (e) => setMapRotationDeg(+e.target.value));
$('rotate-reset').addEventListener('click', () => setMapRotationDeg(0));

// 風軸↑トグル: ONで風向追従の自動回転、手動スライダー/リセットは無効化。OFFで現在角のまま手動へ戻す。
$('windup-toggle').addEventListener('change', (e) => {
  windUp = e.target.checked;
  $('rotate-slider').disabled = windUp;
  $('rotate-reset').disabled = windUp;
  // OFFに戻すときは表示を実回転角へ戻す(windUp中は風向表示のため、手動ドラッグ時のジャンプ防止)。
  if (!windUp) syncRotateControlToMapRot();
  draw(); // ON時は applyWindUpRotation が風向を表示。OFF時はmapRotが現在角のまま維持される。
});

// VMG勝者ネオン トグル: ONで30秒ごと(比較区間内)の最良VMG艇を発光表示。OFFで消灯。表示のみ・保存しない。
// サマリの「艇ごとに比較する」からも ON にする。
function setVmgOn(on) {
  vmgOn = on;
  $('vmg-minute-toggle').checked = on;
  recomputeVmgWinners();
  draw();
}
$('vmg-minute-toggle').addEventListener('change', (e) => setVmgOn(e.target.checked));

// 区間選択: 軌跡上の点を単クリック→1回目=始点, 2回目=終点でクロップを設定
let pendingStart = null; // 選択軸上の時刻(絶対 or elapsed)
const PICK_PX = 8;
function pickTrackTime(px, py) {
  const T = state.transform;
  if (!T.proj) return null;
  let best = null;
  for (const tr of state.tracks) {
    if (!tr.visible) continue;
    for (const p of tr.points) {
      const s = worldToScreen(project(p.lat, p.lon, T.proj), T);
      const d = Math.hypot(s.px - px, s.py - py);
      if (d <= PICK_PX && (!best || d < best.d)) {
        best = { d, time: state.mode === 'elapsed' ? p.t - (tr.tRange?.start ?? 0) : p.t };
      }
    }
  }
  return best ? best.time : null;
}
// 動画アイコンの当たり判定。置いた位置は描画と同じ videoPlacements。「?」の丸は onBadge。
function pickVideo(px, py) {
  const T = state.transform;
  if (!T.proj) return null;
  for (const p of videoPlacements()) {
    const s = worldToScreen(project(p.pos.lat, p.pos.lon, T.proj), T);
    if (p.pos.badge && Math.hypot(s.px + 11 - px, s.py - 8 - py) <= 8) return { ...p, onBadge: true, s };
    if (Math.abs(s.px - px) <= 14 && Math.abs(s.py - py) <= 12) return { ...p, onBadge: false, s };
  }
  return null;
}
// 「?」の動画の艇を手で選ぶ小さなメニュー。選択肢は pure の chooserCandidates。
let chooserEl = null;
function closeTargetChooser() { chooserEl?.remove(); chooserEl = null; }
function openTargetChooser(hit) {
  closeTargetChooser();
  const cands = chooserCandidates(hit.m, daySessions);
  const el = document.createElement('div');
  el.className = 'target-chooser';
  el.style.cssText = `position:absolute;left:${hit.s.px}px;top:${hit.s.py + 12}px;z-index:20;background:#fff;color:#12283a;border:1px solid #12283a;border-radius:6px;padding:4px;font-size:13px;box-shadow:0 2px 8px #0004`;
  const title = document.createElement('div');
  title.textContent = '撮った艇は?';
  title.style.cssText = 'font-weight:600;padding:2px 6px';
  el.appendChild(title);
  const add = (label, sessionId) => {
    const b = document.createElement('button');
    b.textContent = label; b.style.cssText = 'display:block;width:100%;text-align:left;margin:2px 0';
    b.addEventListener('click', () => { closeTargetChooser(); setVideoTarget(hit, sessionId); });
    el.appendChild(b);
  };
  for (const se of cands) add(candidateLabel(se), se.id);
  if (!cands.length) { const n = document.createElement('div'); n.textContent = '候補の艇がありません'; n.style.padding = '2px 6px'; el.appendChild(n); }
  add('閉じる', undefined);
  el.lastChild.addEventListener('click', closeTargetChooser);
  mapCanvas.parentElement.appendChild(el);
  chooserEl = el;
}
// 撮った艇を決める。アップロード済み = PATCH /api/videos/:id/target、旧 = その項目の target(練習の動画だけの PATCH)。
async function setVideoTarget({ m, v }, sessionId) {
  if (sessionId === undefined) return;
  try {
    if (m.source === 'uploaded') {
      await apiSetVideoTarget(m.id, sessionId);
      const u = uploadedApi.find((x) => x.id === m.id);
      if (u) Object.assign(u, { targetSessionId: sessionId, targetConfidence: 'high', targetSource: 'manual' });
    } else {
      v.target = { sessionId, source: 'manual' };
      if (state.currentProjectId) await apiSetLegacyVideoTarget(state.currentProjectId, { name: v.name, t: v.t }, v.target);
    }
    statusEl.textContent = '撮った艇を設定しました';
  } catch (e) {
    statusEl.textContent = `撮った艇を保存できませんでした: ${e.message}`;
  }
  draw();
}
function handleMapClick(px, py) {
  closeTargetChooser();
  const hit = pickVideo(px, py); // 動画バッジ優先
  if (hit) {
    if (hit.onBadge) openTargetChooser(hit);
    else if (hit.v === currentVideo) closeVideoPanel(); // 開いている動画なら閉じる（トグル）
    else openVideoPanel(hit.v); // 別動画/未開なら開く（自動で差し替え）
    return;
  }
  const t = pickTrackTime(px, py);
  if (t == null) return; // 軌跡から離れたクリックは無視
  if (pendingStart == null) {
    pendingStart = t;
    statusEl.textContent = '始点を選択。終点を軌跡上でクリック（Escで取消）';
    draw();
  } else {
    const c = { start: Math.min(pendingStart, t), end: Math.max(pendingStart, t) };
    pendingStart = null;
    state.crop = c; playback.setRange(c);
    statusEl.textContent = '区間を設定しました（下バーのハンドルで全体に戻せます）';
    draw();
  }
}
function cancelPending() {
  if (pendingStart == null) return;
  pendingStart = null; statusEl.textContent = '区間選択を取消しました'; draw();
}

// 左右分割の動画パネル。開閉でキャンバスを左半分に再フィット(クロップは維持)。
let currentVideo = null; // 再生中の動画(GPS現在位置の同期元)
let videoRotation = 0; // 動画の表示回転角(度、表示のみ・保存しない)
// ステージに object-fit:contain で収まるよう動画のボックス寸法を決め、回転を適用。
function applyVideoRotation() {
  const stage = $('video-stage'); const vid = $('video-el');
  if (!stage) return;
  const box = rotatedFitBox(videoRotation, stage.clientWidth, stage.clientHeight);
  vid.style.width = `${box.w}px`;
  vid.style.height = `${box.h}px`;
  vid.style.transform = `translate(-50%, -50%) rotate(${videoRotation}deg)`;
}
function refitTransform() {
  const bounds = computeBounds(state.tracks);
  if (bounds) state.transform = fitTransform(bounds, mapCanvas.width, mapCanvas.height);
  state.transform.rot = mapRot;
}
// 動画の再生位置を絶対時刻に直し、現在モードの軸へ変換して playhead を追従させる。
function syncFromVideo() {
  if (!currentVideo) return;
  const r = firstVisibleTrack();
  const base = state.mode === 'elapsed' && r ? (r.tRange?.start ?? 0) : 0;
  playback.seek(currentVideo.t + (currentVideo.offsetMs ?? 0) + $('video-el').currentTime * 1000 - base);
}
// syncFromVideo の逆算。軸時刻 t を動画の currentTime(秒) に直して動画をシーク。
// seeked イベント → syncFromVideo が playhead を追従させる。
function seekVideoToAxisTime(t) {
  if (!currentVideo) return;
  const vid = $('video-el');
  const r = firstVisibleTrack();
  const base = state.mode === 'elapsed' && r ? (r.tRange?.start ?? 0) : 0;
  const max = Number.isFinite(vid.duration) ? vid.duration : Infinity;
  vid.currentTime = Math.max(0, Math.min((t + base - currentVideo.t - (currentVideo.offsetMs ?? 0)) / 1000, max));
}
// 動画の瞬間コメント欄(②)。動画パネルの動画の下。一覧から選ぶと動画をシークし、GPS は seeked → syncFromVideo で追従する。
const videoComments = createVideoComments({
  root: $('video-comments'), overlayEl: $('video-comment-overlay'), videoEl: $('video-el'),
});
// 練習のコメントの読み書き。読むのは練習の全動画ぶん(key が同じ間は読んだ結果を使い回す)、書くのは video に付ける。
function practiceCommentSource(projectId, video = null) {
  return {
    key: `practice:${projectId}`,
    load: () => apiListVideoComments(projectId),
    create: ({ positionMs, text }) => apiCreateVideoComment(projectId, {
      videoName: video.name, videoT: Math.round(video.t), positionMs, text,
    }),
    update: (id, text) => apiUpdateVideoComment(id, text),
    remove: (id) => apiDeleteVideoComment(id),
  };
}
// 開いている動画のコメントを出す(パネルを開くたびに読み直す)。未保存の練習は案内だけ。
function showVideoComments(v) {
  const projectId = state.currentProjectId;
  if (!projectId) {
    videoComments.setTarget({
      source: null, match: () => false, emptyMessage: '練習を保存するとコメントできます', probe: apiVideoCommentsAvailable,
    });
    return;
  }
  videoComments.setTarget({ source: practiceCommentSource(projectId, v), match: practiceVideoMatch(v), linked: !!v.url });
  videoComments.refresh();
}
// コメント欄の表示・伸び縮みなどでステージの大きさが変わったら、動画の寸法を合わせ直す(操作バーを切らない)。
new ResizeObserver(() => { if (!$('video-panel').classList.contains('hidden')) applyVideoRotation(); }).observe($('video-stage'));
async function openVideoPanel(v) {
  if (v.uploadId) {
    // アップロード済みは再生 URL を開くたびに取り直す(期限つき)。取れなければ開かない。
    try { v.url = (await apiGetVideoStream(v.uploadId)).url; } catch (e) { statusEl.textContent = `動画を再生できません: ${e.message}`; return; }
  }
  const vid = $('video-el');
  $('video-name').textContent = v.name;
  $('video-delete').classList.toggle('hidden', !!v.uploadId && !v.canDelete); // アップロード済みは canDelete のときだけ
  vid.src = v.url;
  $('video-panel').classList.remove('hidden');
  // 動画をmasterにするので app のクロックは止める
  playback.pause(); setPlayBtn(false);
  currentVideo = v;
  videoRotation = 0; // 表示のみ・毎回リセット
  // パネルで幅が変わってもユーザーの pan/zoom は保持(cx,cy,scale はそのまま、w/h だけ更新)。
  resizeCanvas(); draw(); renderSidebar();
  applyVideoRotation(); // パネル表示後にステージ寸法へ合わせる
  showVideoComments(v);
  vid.play().catch(() => { /* autoplayブロックは手動再生に委ねる */ });
}
function closeVideoPanel() {
  const panel = $('video-panel');
  if (panel.classList.contains('hidden')) return;
  const vid = $('video-el');
  vid.pause(); vid.removeAttribute('src'); vid.load();
  currentVideo = null;
  videoComments.setTarget(null);
  panel.classList.add('hidden');
  // 閉じても pan/zoom を保持(開く時と対称)。全体には戻さない。
  resizeCanvas(); draw(); renderSidebar();
}

// マーク配置: 右クリック→4択メニュー→クリック地点に配置
const markMenu = $('mark-menu');
let menuPos = null;
let markSeq = 0;
function hideMenu() { markMenu.classList.add('hidden'); menuPos = null; }
mapCanvas.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (!state.transform.proj) { statusEl.textContent = '先にGPS軌跡を読み込んでください'; return; }
  menuPos = { px: e.offsetX, py: e.offsetY };
  markMenu.style.left = `${e.offsetX}px`;
  markMenu.style.top = `${e.offsetY}px`;
  markMenu.classList.remove('hidden');
});
markMenu.querySelectorAll('button').forEach((b) =>
  b.addEventListener('click', () => {
    if (!menuPos) return;
    const world = screenToWorld(menuPos, state.transform);
    const { lat, lon } = unproject(world.x, world.y, state.transform.proj);
    state.marks.push({ id: `mk${markSeq++}`, lat, lon, shape: b.dataset.shape, color: b.dataset.color });
    recomputeWindAxis(); hideMenu(); draw(); renderSidebar();
  }));
window.addEventListener('pointerdown', (e) => { if (!markMenu.contains(e.target)) hideMenu(); });

// タイムライン右クリック小メニュー: [風軸を再推定] / [風軸を手動設定] / [タック/ジャイブを除外] / [除外を解除] / [ピンを刺す/消す]。
const windaxisMenu = $('windaxis-menu');
let tlMenu = null; // { t, pinIdx }（右クリック時の軸時刻とヒットしたピン番号）
function hideTimelineMenu() { windaxisMenu.classList.add('hidden'); tlMenu = null; }
function openTimelineMenu({ clientX, clientY, t, pinIdx }) {
  if (!state.tracks.length) { statusEl.textContent = '先にGPS軌跡を読み込んでください'; return; }
  tlMenu = { t, pinIdx };
  windaxisMenu.classList.remove('hidden');
  placeMenuTowardCenter(windaxisMenu, clientX, clientY);
}
// ポップアップを画面の中心側へ開く: カーソルが画面の右半分なら左へ、下半分なら上へ広げる。画面外にははみ出さない。
// el は position: fixed で表示済み(大きさを測るため)であること。
function placeMenuTowardCenter(el, clientX, clientY) {
  const w = el.offsetWidth, h = el.offsetHeight, margin = 4;
  const vw = window.innerWidth, vh = window.innerHeight;
  let left = clientX > vw / 2 ? clientX - w : clientX;
  let top = clientY > vh / 2 ? clientY - h : clientY;
  left = Math.max(margin, Math.min(left, vw - w - margin));
  top = Math.max(margin, Math.min(top, vh - h - margin));
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}
// 現在の選択範囲(crop)を絶対epochへ変換して返す。未選択なら null(ステータス表示)。
function cropAbsRange() {
  const base = currentBase();
  const range = { start: state.crop.start + base, end: state.crop.end + base };
  if (!(range.end > range.start)) { statusEl.textContent = '先に下バーで区間を選択してください'; return null; }
  return range;
}

// 選択範囲(crop)を、表示中の全艇の windAxisOverrides に entry(再推定 or 手動固定角)で適用。
function applyOverrideToVisible(entry, doneMsg) {
  const visible = state.tracks.filter((t) => t.visible);
  if (visible.length === 0) { statusEl.textContent = '表示中の艇がありません'; return; }
  for (const tr of visible) tr.windAxisOverrides = pushOverride(tr.windAxisOverrides, entry);
  recomputeWindAxis(); // 上書き後データで風軸ストリップ・風軸↑・VMGを再計算
  draw();
  statusEl.textContent = `${doneMsg}（${visible.length}艇）`;
}

function reestimateWindAxisForCrop() {
  const range = cropAbsRange();
  if (!range) return;
  applyOverrideToVisible(range, '選択区間の風軸を再推定しました');
}

// 選択区間の風軸を手動角度(0–360°)で固定する。
function setManualWindAxisForCrop() {
  const range = cropAbsRange();
  if (!range) return;
  const input = window.prompt('この区間の風向を度で入力 (0–360)');
  if (input == null) return; // キャンセル
  const deg = Number(input.trim());
  if (!Number.isFinite(deg)) { statusEl.textContent = '数値を入力してください'; return; }
  applyOverrideToVisible({ ...range, manualDeg: deg }, `選択区間の風軸を ${Math.round(((deg % 360) + 360) % 360)}° に設定しました`);
}

// 選択範囲(crop)のタック/ジャイブを、表示中の全艇で誤検出として除外する / 除外を取り消す。
// 除外は track.maneuverExclusions に保存され、地図のピン・top3・VMG 欄の回数に効く。
function setManeuverExclusionForCrop(exclude) {
  const range = cropAbsRange();
  if (!range) return;
  const visible = state.tracks.filter((t) => t.visible);
  if (visible.length === 0) { statusEl.textContent = '表示中の艇がありません'; return; }
  const inRange = maneuverRows.filter((r) => visible.includes(r.track) && r.tMs >= range.start && r.tMs <= range.end).length;
  for (const tr of visible) {
    tr.maneuverExclusions = exclude
      ? addManeuverExclusion(tr.maneuverExclusions, range)
      : removeManeuverExclusions(tr.maneuverExclusions, range);
  }
  recomputeSailBands();
  recomputeVmgWinners();
  draw();
  statusEl.textContent = exclude
    ? `選択区間のタック/ジャイブを除外しました（${visible.length}艇${vmgOn ? `・${inRange}件` : ''}）`
    : `選択区間のタック/ジャイブの除外を解除しました（${visible.length}艇）`;
}

windaxisMenu.querySelectorAll('button').forEach((b) =>
  b.addEventListener('click', () => {
    const act = b.dataset.act;
    if (act === 'reestimate') {
      reestimateWindAxisForCrop();
    } else if (act === 'manual') {
      setManualWindAxisForCrop();
    } else if (act === 'exclude-maneuver') {
      setManeuverExclusionForCrop(true);
    } else if (act === 'unexclude-maneuver') {
      setManeuverExclusionForCrop(false);
    } else if (act === 'pin' && tlMenu) {
      if (tlMenu.pinIdx >= 0) state.pins.splice(tlMenu.pinIdx, 1);
      else state.pins.push(tlMenu.t + currentBase());
      draw();
    }
    hideTimelineMenu();
  }));
window.addEventListener('pointerdown', (e) => { if (!windaxisMenu.contains(e.target)) hideTimelineMenu(); });

// トラック色変更: スウォッチ→パレット12色ポップアップ→クリックで変更
const colorMenu = $('color-menu');
let colorTargetIdx = null;
colorMenu.innerHTML = PALETTE.map((c) =>
  `<button class="color-swatch" style="background:${c}" data-c="${c}" title="${c}"></button>`).join('');
function hideColorMenu() { colorMenu.classList.add('hidden'); colorTargetIdx = null; }
function openColorMenu(i, anchorEl) {
  colorTargetIdx = i;
  const r = anchorEl.getBoundingClientRect();
  colorMenu.style.left = `${r.left}px`;
  colorMenu.style.top = `${r.bottom + 4}px`;
  colorMenu.querySelectorAll('.color-swatch').forEach((b) =>
    b.classList.toggle('active', b.dataset.c === state.tracks[i]?.color));
  colorMenu.classList.remove('hidden');
}
colorMenu.querySelectorAll('.color-swatch').forEach((b) =>
  b.addEventListener('click', () => {
    const tr = state.tracks[colorTargetIdx];
    if (tr) { tr.color = b.dataset.c; draw(); renderSidebar(); renderVmgLegend(); } // 凡例の色を更新
    hideColorMenu();
  }));
window.addEventListener('pointerdown', (e) => {
  if (!colorMenu.contains(e.target) && !e.target.classList.contains('swatch-btn')) hideColorMenu();
});

window.addEventListener('keydown', (e) => { if (e.key === 'Escape') { hideMenu(); hideColorMenu(); cancelPending(); closeVideoPanel(); closeDaySummary(); } });
$('video-close').addEventListener('click', closeVideoPanel);
$('video-rotate').addEventListener('click', () => { videoRotation = nextRotation(videoRotation); applyVideoRotation(); });
$('video-delete').addEventListener('click', () => {
  if (!currentVideo) return;
  if (currentVideo.uploadId) deleteUploadedVideo(currentVideo.uploadId);
  else deleteVideo(state.videos.indexOf(currentVideo));
});
// 再生中はrAFで毎フレーム同期(滑らか)。停止/スクラブ時はtimeupdate/seekedで追従。
function videoTickLoop() {
  const vid = $('video-el');
  if (!currentVideo || vid.paused) return;
  syncFromVideo();
  requestAnimationFrame(videoTickLoop);
}
$('video-el').addEventListener('play', () => requestAnimationFrame(videoTickLoop));
$('video-el').addEventListener('timeupdate', syncFromVideo);
$('video-el').addEventListener('seeked', syncFromVideo);

// ================= 反省ノート =================
let editorOpen = false;
let editingId = null;        // 既存反省の編集時にそのid
let pendingPeople = [];      // 挿入済みメンション [{fullName, given}]
let pendingVideos = [];      // 挿入済み動画 [{name, tMs, token}]
let currentWind = null;      // 取得/入力中の風 {dir,speed,source,station,obsMs}
let windEdited = false;      // ユーザーが風欄を手編集したか
let reflSeq = 0;
const mention = { active: false, atPos: -1, items: [], index: 0 };

// 風向セレクトを16方位(＋空)で初期化。
(function initWindSelect() {
  const sel = $('refl-wind-dir');
  sel.innerHTML = '<option value="">—</option>'
    + DIR_NAMES.map((d) => `<option value="${d}">${d}</option>`).join('');
})();

// 艇セッティング/反省内容の日本語ラベル(キー順は reflections.js の *_FIELDS に従う)。
const RIG_LABELS = {
  boatNo: '船番号', gear: 'ギア', prebend: 'プリベンド', rake: 'レーキ',
  sideTension: 'サイドテンション', foreTension: 'フォアテンション', puller: 'プラー',
  peakRope: 'ピークロープ', bridleHeight: 'ブライダル高', jibLeader: 'ジブリーダー',
  jibPull: 'ジブ引き量', vangPull: 'バング引き量',
};
const NOTE_LABELS = {
  goal: '目標', issue: '感じている課題', discovery: '発見',
  slowFactor: '遅かった要因', fastFactor: '速かった要因',
};

// 保存済み全練習を deserialize して {id, name, project}[] で返す。
// ダッシュボードと進捗画面で共有。読み込みは並列化し、結果をキャッシュする
// (保存/削除時に invalidateProjectEntriesCache で破棄)。呼び出し側が push で
// 加工する(進捗画面の現在練習など)ため、キャッシュは複製して返す。
let projectEntriesCache = null;
async function loadProjectEntries() {
  if (projectEntriesCache) return [...projectEntriesCache];
  const list = await store.listProjects();
  const settled = await Promise.all(list.map(async ({ id, name }) => {
    try { return { id, name, project: deserializeProject(await store.readProject(id)) }; }
    catch { return null; } // 壊れたファイルはスキップ
  }));
  projectEntriesCache = settled.filter(Boolean);
  return [...projectEntriesCache];
}
function invalidateProjectEntriesCache() { projectEntriesCache = null; }

const dashboard = createDashboard({
  rigLabels: RIG_LABELS,
  loadEntries: loadProjectEntries,
});

// 進捗画面: 保存済み全練習の反省に加え、現在の未保存練習(取込直後の反省を含む)も渡す。
// 反省 id で重複排除するため、保存済みと現在練習が同一でも二重計上しない(progress.js 側)。
// 集計に使うのは反省だけなので、軌跡(点列)を含む練習全体ではなく反省だけの一覧を読む(軽い)。
const progress = createProgress({
  viewer: () => store.progressViewer(),
  loadEntries: async () => {
    const entries = (await store.listReflections())
      .map(({ id, name, reflections, locked }) => ({ id, name, project: { reflections: Array.isArray(reflections) ? reflections : [] }, locked }));
    if (state.reflections.length) {
      entries.push({ name: '(現在の練習・未保存)', project: { reflections: state.reflections } });
    }
    return entries;
  },
  // 進捗オーバーレイは API(store) に永続化。
  loadProgressData: async () => store.readProgress(),
  saveProgressData: async (obj) => { await store.writeProgress(obj); },
  // 目標の変化枠の「ロードマップ」表示(読み取り専用)用。編集は roadmap 画面。
  loadRoadmapData: async () => store.readRoadmap(),
  // ロードマップ表示の下の「変更」リンクから編集画面へ遷移。
  onEditRoadmap: showRoadmap,
});

// 目標ロードマップ: API(store) に永続化。
const roadmap = createRoadmap({
  loadRoadmapData: async () => store.readRoadmap(),
  saveRoadmapData: async (obj) => { await store.writeRoadmap(obj); },
});

// ================= チューニングガイド =================
// ダッシュボード下部に North Sails のチューニングガイド(PDF)をタブで表示する。
// N12 艇(4899/4859/4807)と N9 艇(4677/4519/4304)でガイドが異なるため切替式。
// 既定は最小表示(畳んだ状態=タブだけ)。60vh の PDF が常時開くとダッシュボードの
// グラフ領域(dashboard-stage)が高さ0まで潰れるため、タブクリックで初めて展開する。
(function initTuningGuide() {
  const section = $('tuning-guide-section');
  const frame = $('tuning-guide-frame');
  const tabs = document.querySelectorAll('#tuning-guide-tabs .tg-tab');
  if (!section || !frame || !tabs.length) return;
  const SRC = {
    n12: 'src/references/tuning_guide_n12.pdf',
    n9: 'src/references/tuning_guide_n9.pdf',
  };
  let openGuide = null; // 現在展開中のガイド('n12'|'n9')。畳んでいれば null。
  const collapse = () => {
    openGuide = null;
    section.classList.add('collapsed');
    tabs.forEach((t) => t.classList.remove('active'));
    frame.removeAttribute('src'); // PDF を破棄して負荷を下げる(次回展開で再取得)
  };
  const expand = (guide) => {
    openGuide = guide;
    section.classList.remove('collapsed');
    tabs.forEach((t) => t.classList.toggle('active', t.dataset.guide === guide));
    frame.src = SRC[guide] || SRC.n12;
  };
  collapse(); // 初期状態=最小表示
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      const g = tab.dataset.guide;
      if (openGuide === g) collapse(); // 展開中の同じタブ→畳む(トグル)
      else expand(g);                  // それ以外→そのガイドを展開
    });
  }
})();

// 反省エディタの艇セッティング(数値12項目)と反省内容(テキスト5項目)を動的生成。
(function buildReflFields() {
  $('refl-rig').innerHTML = RIG_FIELDS.map((f) =>
    `<label>${RIG_LABELS[f]}<input id="rig-${f}" type="number" step="any" inputmode="decimal" /></label>`).join('');
  $('refl-notes').innerHTML = NOTE_FIELDS.map((f) =>
    `<label class="refl-note">${NOTE_LABELS[f]}<textarea id="note-${f}" rows="2"></textarea></label>`).join('');
})();

function setRigInputs(rig) {
  for (const f of RIG_FIELDS) $(`rig-${f}`).value = rig?.[f] ?? '';
}
function getRigInputs() {
  const out = {};
  for (const f of RIG_FIELDS) out[f] = $(`rig-${f}`).value;
  return out;
}
function setNotesInputs(notes) {
  for (const f of NOTE_FIELDS) $(`note-${f}`).value = notes?.[f] ?? '';
}
function getNotesInputs() {
  const out = {};
  for (const f of NOTE_FIELDS) out[f] = $(`note-${f}`).value;
  return out;
}

// 練習日時(絶対時刻の全体範囲, JST日付)。トラック未読込なら practiceDate から補完。
function practiceInfo() {
  const fmt = (ms) => new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ms));
  const range = globalRange(state.tracks, 'absolute');
  if (range.end > range.start) {
    return { date: fmt(range.start), startMs: range.start, endMs: range.end };
  }
  if (state.practiceDate != null) {
    return { date: fmt(state.practiceDate), startMs: state.practiceDate, endMs: state.practiceDate };
  }
  return null;
}

// 保存済み反省の一覧をサイドバーに描画。
function renderReflectionList() {
  const list = $('reflection-list'); list.innerHTML = '';
  state.reflections.forEach((r, i) => {
    const row = document.createElement('div'); row.className = 'refl-row';
    const snippet = (r.text || '(空)').replace(/\s+/g, ' ').slice(0, 40);
    const wind = windLabel(r.wind, { formatObs: formatObsTime }).replace('風: ', '');
    const meta = [r.practice?.date && escapeHtml(r.practice.date), wind && `${icon('wind')} ${escapeHtml(wind)}`]
      .filter(Boolean).join(' ・ ');
    row.innerHTML =
      `<span class="refl-snippet" data-edit="${i}">${escapeHtml(snippet)}`
      + `<div class="refl-meta">${meta}</div></span>`
      // 消せるのは自分が作った反省だけ(サーバも同じ判定で残す)。
      + (state.lockedReflections?.has(String(r.id)) ? '' : `<button class="refl-del" data-delrefl="${i}" title="削除">×</button>`);
    list.appendChild(row);
  });
  list.querySelectorAll('span[data-edit]').forEach((s) =>
    s.addEventListener('click', (e) => openReflectionEditor(state.reflections[+e.currentTarget.dataset.edit])));
  list.querySelectorAll('button[data-delrefl]').forEach((b) =>
    b.addEventListener('click', (e) => {
      if (!window.confirm('この練習データ（反省）を削除しますか？この操作は元に戻せません。')) return;
      state.reflections.splice(+e.target.dataset.delrefl, 1);
      persistReflections(); renderReflectionList();
    }));
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function formatObsTime(ms) {
  return new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(ms));
}
function persistReflections() { saveReflections(state.reflections); }

function setWindInputs(wind) {
  $('refl-wind-dir').value = wind?.dir ?? '';
  $('refl-wind-speed').value = wind && wind.speed != null ? wind.speed : '';
  $('refl-wind-src').textContent = wind
    ? (wind.source === 'amedas'
      ? `アメダス${wind.station ?? ''}${wind.obsMs != null ? ' ' + formatObsTime(wind.obsMs) : ''}`
      : wind.source === 'csv'
        ? `${wind.station ?? ''}(CSV)${wind.obsMs != null ? ' ' + formatObsTime(wind.obsMs) : ''}`
        : '手入力')
    : '';
}

// エディタを開く(existing を渡せば編集、無ければ新規)。
async function openReflectionEditor(existing = null) {
  editorOpen = true;
  editingId = existing?.id ?? null;
  windEdited = false;
  const members = memberList();
  $('refl-text').value = existing?.text ?? '';
  {
    const ms = state.practiceDate ?? existing?.practice?.startMs ?? practiceInfo()?.startMs ?? null;
    $('refl-date').value = ms != null ? msToJstWall(ms) : '';
  }
  pendingPeople = (existing?.people ?? []).map((full) => {
    const m = members.find((x) => x.fullName === full);
    return { fullName: full, given: m?.given ?? full.split(' ').pop() };
  });
  pendingVideos = (existing?.videos ?? []).map((v) => ({
    name: v.name, tMs: v.tMs ?? 0, token: videoToken(v.name, v.tMs ?? 0),
  }));
  $('refl-title').textContent = existing ? '反省を編集' : '反省を記入';
  $('reflection-editor').classList.remove('hidden');
  // エディタ表示でステージが縮む → canvasバッファは再計算(潰れ防止)。ただし pan/zoom は保持(全体に戻さない)。
  resizeCanvas(); draw();
  hideMention();
  $('refl-text').focus();

  if (existing) {
    // 編集: 保存済みの艇セッティング/波高/反省内容を復元。
    setRigInputs(existing.rig);
    setNotesInputs(existing.notes);
    $('refl-waveHeight').value = existing.waveHeight ?? '';
  } else {
    // 新規: 直前の反省の艇セッティングを初期値にプリフィル(微調整だけで済む)。天候は引き継がない。
    setRigInputs(previousRig(state.reflections));
    setNotesInputs(null);
    $('refl-waveHeight').value = '';
  }

  if (existing) {
    currentWind = existing.wind ?? null;
    setWindInputs(currentWind);
  } else {
    currentWind = null;
    setWindInputs(null);
    $('refl-wind-src').textContent = '風取得中…';
    const target = firstVisibleTrack() ? nowAbsolute() : (state.practiceDate ?? Date.now());
    // アメダスAPIで取れないとき(取得失敗/配信範囲外の過去日)は辻堂の時別CSVへ。
    const w = await fetchWind(target) ?? await fetchWindFromCsv(target);
    // 取得中にユーザーが手入力/別操作したら上書きしない。
    if (editorOpen && !editingId && !windEdited) {
      currentWind = w;
      setWindInputs(w);
      if (!w) $('refl-wind-src').textContent = '自動取得できず(手入力してください)';
    }
  }
}

function closeReflectionEditor() {
  editorOpen = false; editingId = null;
  hideMention();
  $('reflection-editor').classList.add('hidden');
  // エディタを閉じるとステージが元の高さに戻る → canvasバッファは再計算。pan/zoom は保持(開く時と対称)。
  resizeCanvas(); draw();
}

function videoToken(name, tMs) { return `[動画:${name}@${formatVideoPos(tMs)}]`; }

// 動画メンションを本文カーソル位置に挿入(「クリックで動画をメンション」)。
function insertVideoMention(v) {
  const tMs = v === currentVideo ? $('video-el').currentTime * 1000 : 0;
  const token = videoToken(v.name, tMs);
  insertAtCaret(token + ' ');
  pendingVideos.push({ name: v.name, tMs, token });
  statusEl.textContent = `動画「${v.name}」を反省にメンションしました`;
}

function insertAtCaret(text) {
  const ta = $('refl-text');
  const s = ta.selectionStart ?? ta.value.length;
  const e = ta.selectionEnd ?? ta.value.length;
  ta.value = ta.value.slice(0, s) + text + ta.value.slice(e);
  const pos = s + text.length;
  ta.setSelectionRange(pos, pos);
  ta.focus();
}

// --- @メンションのオートコンプリート ---
function updateMention() {
  const ta = $('refl-text');
  const caret = ta.selectionStart ?? ta.value.length;
  const before = ta.value.slice(0, caret);
  const m = before.match(/@([^\s@]*)$/); // 直近の@以降(空白を含まない)
  if (!m) { hideMention(); return; }
  mention.atPos = caret - m[0].length;
  mention.items = filterMembers(m[1]);
  mention.index = 0;
  renderMention();
}

function renderMention() {
  const box = $('refl-mention');
  if (!mention.items.length) { hideMention(); return; }
  mention.active = true;
  box.innerHTML = mention.items.map((m, i) =>
    `<li data-i="${i}" class="${i === mention.index ? 'active' : ''}">`
    + `${escapeHtml(m.displayName ?? m.fullName)}<span class="m-kana">${escapeHtml(m.kana)}</span></li>`).join('');
  box.classList.remove('hidden');
  box.querySelectorAll('li').forEach((li) =>
    li.addEventListener('mousedown', (e) => { // mousedownでtextareaのblur前に確定
      e.preventDefault(); chooseMention(+li.dataset.i);
    }));
}

function hideMention() { mention.active = false; $('refl-mention').classList.add('hidden'); }

function chooseMention(i) {
  const m = mention.items[i];
  if (!m) return;
  const ta = $('refl-text');
  const caret = ta.selectionStart ?? ta.value.length;
  const insert = `@${m.given} `;
  ta.value = ta.value.slice(0, mention.atPos) + insert + ta.value.slice(caret);
  const pos = mention.atPos + insert.length;
  ta.setSelectionRange(pos, pos);
  if (!pendingPeople.some((p) => p.fullName === m.fullName)) {
    pendingPeople.push({ fullName: m.fullName, given: m.given });
  }
  hideMention();
  ta.focus();
}

function saveReflection() {
  const text = $('refl-text').value.trim();
  // 日時が入力/変更されていればページ練習日時に反映(最初に入った値を採用、変更は上書き)。
  const dateMs = jstWallToMs($('refl-date').value);
  if (Number.isFinite(dateMs) && (state.practiceDate == null || dateMs !== state.practiceDate)) {
    state.practiceDate = dateMs;
  }
  const dir = $('refl-wind-dir').value;
  const speedRaw = $('refl-wind-speed').value;
  const speed = speedRaw === '' ? null : Number(speedRaw);
  const wind = (dir || speed != null) ? {
    dir, speed,
    source: windEdited ? 'manual' : (currentWind?.source ?? 'manual'),
    station: currentWind?.station,
    obsMs: currentWind?.obsMs,
  } : null;
  // 本文に残っているメンションだけを構造化して保存(手で消したものは除外)。
  const people = pendingPeople.filter((p) => text.includes(`@${p.given}`)).map((p) => p.fullName);
  const videos = pendingVideos.filter((v) => text.includes(v.token)).map((v) => ({ name: v.name, tMs: v.tMs }));
  // 数値/テキストの正規化は createReflection に任せる(空欄→null 等)。
  const fields = {
    text, people, videos, wind,
    rig: getRigInputs(), waveHeight: $('refl-waveHeight').value, notes: getNotesInputs(),
  };

  if (editingId) {
    const idx = state.reflections.findIndex((r) => r.id === editingId);
    if (idx >= 0) {
      const prev = state.reflections[idx];
      state.reflections[idx] = createReflection({
        id: prev.id, createdAt: prev.createdAt, practice: practiceInfo() ?? prev.practice, ...fields,
      });
    }
  } else {
    state.reflections.push(createReflection({
      id: `refl${Date.now()}_${reflSeq++}`, createdAt: Date.now(),
      practice: practiceInfo(), ...fields,
    }));
  }
  persistReflections();
  closeReflectionEditor();
  renderReflectionList();
  statusEl.textContent = '反省を保存しました';
}

$('reflection-add').addEventListener('click', () => openReflectionEditor(null));
$('refl-cancel').addEventListener('click', closeReflectionEditor);
$('refl-save').addEventListener('click', saveReflection);

// ================= 議事録一括インポート =================
let importRows = []; // [{ block, memberFullName|null, include }]

function openImportModal() {
  $('import-text').value = '';
  $('import-preview').innerHTML = '';
  $('import-wind').textContent = '';
  $('import-date').value = state.practiceDate != null ? msToJstWall(state.practiceDate) : '';
  importRows = [];
  $('import-modal').classList.remove('hidden');
}
function closeImportModal() { $('import-modal').classList.add('hidden'); }

// 現在のJST年(議事録に年が無い場合の補完に使う)。
function currentJstYear() {
  return Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric' }).format(new Date()));
}

// テキストをパースしてプレビュー行を構築。
function rebuildImportPreview(text) {
  // 議事録本文から日時を抽出(取れれば #import-date が空のときだけプリフィル。上書きしない)。
  if (!$('import-date').value) {
    const dt = parseMinutesDate(text, { defaultYear: currentJstYear() });
    if (dt) {
      const two = (n) => String(n).padStart(2, '0');
      $('import-date').value = `${dt.y}-${two(dt.mo)}-${two(dt.d)}T${two(dt.h)}:${two(dt.mi)}`;
    }
  }
  const roster = memberList();
  const blocks = parseMinutes(text);
  importRows = blocks.map((b) => {
    const { member } = matchMember(b.headerName, b.fullNameHint, roster);
    return { block: b, memberFullName: member?.fullName ?? null, include: true };
  });
  renderImportPreview(roster);
}

function renderImportPreview(roster = memberList()) {
  const el = $('import-preview');
  if (!importRows.length) { el.innerHTML = '<p>議事録を入力するとプレビューされます。</p>'; return; }
  const opts = (sel) => ['<option value="">(未割当)</option>']
    .concat(roster.map((m) => `<option value="${escapeHtml(m.fullName)}"${m.fullName === sel ? ' selected' : ''}>${escapeHtml(m.displayName ?? m.fullName)}</option>`)).join('');
  el.innerHTML = importRows.map((row, i) => {
    const b = row.block;
    return `<div class="import-row${row.memberFullName ? '' : ' unmatched'}">`
      + `<label><input type="checkbox" data-inc="${i}" ${row.include ? 'checked' : ''} /> 取込</label>`
      + `<span class="ir-head">${escapeHtml(b.headerName)}${b.fullNameHint ? '（' + escapeHtml(b.fullNameHint) + '）' : ''} →</span>`
      + `<select data-member="${i}">${opts(row.memberFullName)}</select>`
      + `<div class="ir-notes">目標: ${escapeHtml(b.goal || '—')}／課題: ${escapeHtml(b.issue || '—')}／発見: ${escapeHtml(b.discovery || '—')}</div>`
      + `</div>`;
  }).join('');
  el.querySelectorAll('select[data-member]').forEach((s) =>
    s.addEventListener('change', (e) => { importRows[+e.target.dataset.member].memberFullName = e.target.value || null; }));
  el.querySelectorAll('input[data-inc]').forEach((cb) =>
    cb.addEventListener('change', (e) => { importRows[+e.target.dataset.inc].include = e.target.checked; }));
}

// 取込実行: 練習の風を1回取得し、採用行を反省化して追加。
async function runImport() {
  const rows = importRows.filter((r) => r.include && r.memberFullName);
  if (!rows.length) { statusEl.textContent = '取込対象がありません(部員を割り当ててください)'; return; }
  // ダイアログ日時をページ練習日時へ反映(未設定なら設定、変更なら上書き)。
  const dImp = jstWallToMs($('import-date').value);
  if (Number.isFinite(dImp) && (state.practiceDate == null || dImp !== state.practiceDate)) {
    state.practiceDate = dImp;
  }
  const practice = practiceInfo();
  const target = firstVisibleTrack() ? nowAbsolute() : (state.practiceDate ?? Date.now());
  const wind = await fetchWind(target) ?? await fetchWindFromCsv(target);
  for (const row of rows) {
    const b = row.block;
    state.reflections.push(createReflection({
      id: `refl${Date.now()}_${reflSeq++}`, createdAt: Date.now(),
      text: b.raw, people: [row.memberFullName], wind, practice,
      notes: { goal: b.goal, issue: b.issue, discovery: b.discovery },
    }));
  }
  persistReflections();
  renderReflectionList();
  closeImportModal();
  statusEl.textContent = `${rows.length}名分の反省を議事録から取込みました`;
}

$('reflection-import').addEventListener('click', openImportModal);
$('import-cancel').addEventListener('click', closeImportModal);
$('import-run').addEventListener('click', runImport);
$('import-file').addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  const text = await f.text();
  $('import-text').value = text;
  rebuildImportPreview(text);
});
$('import-text').addEventListener('input', (e) => rebuildImportPreview(e.target.value));
// 反省内の各セクション(details)を展開/折りたたむとエディタ高さが変わりステージが伸縮する
// → canvasバッファは再計算(潰れ/伸び防止)。pan/zoom は保持(全体に戻さない)。
document.querySelectorAll('#reflection-editor .refl-section').forEach((d) =>
  d.addEventListener('toggle', () => { resizeCanvas(); draw(); }));
$('refl-wind-dir').addEventListener('change', () => { windEdited = true; });
$('refl-wind-speed').addEventListener('input', () => { windEdited = true; });
$('refl-text').addEventListener('input', updateMention);
$('refl-text').addEventListener('click', updateMention);
$('refl-text').addEventListener('keydown', (e) => {
  if (!mention.active) return;
  if (e.key === 'ArrowDown') { e.preventDefault(); mention.index = (mention.index + 1) % mention.items.length; renderMention(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); mention.index = (mention.index - 1 + mention.items.length) % mention.items.length; renderMention(); }
  else if (e.key === 'Enter') { e.preventDefault(); chooseMention(mention.index); }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); hideMention(); }
});

window.addEventListener('resize', () => { resizeCanvas(); recomputeView(); draw(); applyVideoRotation(); });
resizeCanvas();
draw();
renderReflectionList();

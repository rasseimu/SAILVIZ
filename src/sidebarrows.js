// src/sidebarrows.js
// サイドバーの軌跡の行・印の行を HTML 文字列にする純関数。DOM 非依存(node:test で検証する)。
// 艇名・色は CSV や保存済みの練習(サーバ)から来るので、そのまま HTML にしない。

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function safeColor(c) {
  return typeof c === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(c) ? c : '#888';
}

// i は state.tracks の番号。
export function trackRowHtml(tr, i) {
  return `<input type="checkbox" ${tr.visible ? 'checked' : ''} data-i="${i}" />`
    + `<span class="swatch swatch-btn" style="background:${safeColor(tr.color)}" data-color="${i}" title="クリックで色を変更"></span>`
    + `<span class="track-name" data-i="${i}" title="ダブルクリックで名前を変更">${escapeHtml(tr.name ?? '')}</span>`
    + `<button data-del="${i}">×</button>`;
}

// i は state.marks の番号。
export function markRowHtml(mk, i) {
  const glyph = mk.shape === 'triangle' ? '▲' : '●';
  return `<span style="color:${safeColor(mk.color)}">${glyph}</span>`
    + `<span>${mk.shape === 'triangle' ? '三角' : '丸'}</span>`
    + `<button data-delmark="${i}">×</button>`;
}

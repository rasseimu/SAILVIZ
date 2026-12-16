import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { serializeProject, deserializeProject, PROJECT_VERSION } from '../src/project.js';
import { daySummarySourceKey } from '../src/daysummary.js';

function sampleState() {
  return {
    mode: 'elapsed',
    accuracyFilter: false,
    crop: { start: 10, end: 90 },
    tracks: [{
      id: 'a.csv', name: 'a.csv', color: '#1c72b8', visible: true,
      points: [{ t: 0, lat: 35, lon: 139 }, { t: 1000, lat: 35.1, lon: 139.1 }],
      bounds: { minLat: 35, maxLat: 35.1, minLon: 139, maxLon: 139.1 },
      tRange: { start: 0, end: 1000 },
    }],
    events: [{ kind: 'point', t: 500, tEnd: null, label: 'タック', lat: null, lon: null }],
    marks: [{ id: 'mk0', lat: 35.05, lon: 139.05, shape: 'triangle', color: '#e02020' }],
    pins: [250, 750],
    videos: [{ id: 'vid0', t: 300, url: 'blob:xyz', name: 'v.mp4', durationMs: 5000 }],
    reflections: [{ id: 'r1', createdAt: 1, text: 'メモ', people: [], videos: [], wind: null, practice: null }],
    practiceDate: 1757217000000,
    // 直列化されてはいけないもの
    transform: { scale: 1, cx: 0, cy: 0, w: 800, h: 600, proj: () => {} },
  };
}

test('serialize→deserialize でトラック/タグ/マーク/ピン/動画メタ/反省/モード/クロップが保たれる', () => {
  const out = deserializeProject(serializeProject(sampleState(), { savedAt: '2026-08-17T00:00:00.000Z' }));
  assert.equal(out.mode, 'elapsed');
  assert.equal(out.accuracyFilter, false);
  assert.deepEqual(out.crop, { start: 10, end: 90 });
  assert.equal(out.tracks[0].points.length, 2);
  assert.equal(out.marks[0].shape, 'triangle');
  assert.equal(out.marks[0].lat, 35.05);
  assert.deepEqual(out.pins, [250, 750]);
  assert.equal(out.videos[0].name, 'v.mp4');
  assert.equal(out.reflections[0].text, 'メモ');
});

test('transform と video.url は保存オブジェクトに含まれない', () => {
  const saved = serializeProject(sampleState(), { savedAt: 's' });
  assert.equal('transform' in saved, false);
  assert.equal('url' in saved.videos[0], false);
  assert.equal(saved.version, PROJECT_VERSION);
  assert.equal(saved.savedAt, 's');
});

test('version 不一致は throw', () => {
  assert.throws(() => deserializeProject({ version: 999 }));
  assert.throws(() => deserializeProject(null));
});

test('basemap: image/bounds/z が round-trip し、実行時フィールド(img)は落ちる', () => {
  const st = sampleState();
  const bounds = { minLat: 35, maxLat: 35.1, minLon: 139, maxLon: 139.1 };
  st.basemap = { image: 'data:image/png;base64,AAAA', bounds, z: 15, img: { fake: true } };
  const saved = serializeProject(st, { savedAt: 's' });
  assert.equal('img' in saved.basemap, false);
  assert.equal(saved.basemap.image, 'data:image/png;base64,AAAA');
  assert.equal(saved.basemap.z, 15);
  const back = deserializeProject(saved);
  assert.deepEqual(back.basemap.bounds, bounds);
  assert.equal(back.basemap.image, 'data:image/png;base64,AAAA');
});

test('basemap: 未設定/不正は null', () => {
  const st = sampleState();
  assert.equal(serializeProject(st).basemap, null); // basemap未設定
  assert.equal(deserializeProject({ version: 1 }).basemap, null);
  assert.equal(deserializeProject({ version: 1, basemap: { image: 'x' } }).basemap, null); // bounds欠落
});

function baseState() {
  return {
    mode: 'absolute', accuracyFilter: true,
    crop: { start: 0, end: 1000 },
    tracks: [{
      id: 'Location.csv', name: 'A', color: '#111', visible: true,
      points: [{ t: 0, lat: 35, lon: 139 }], bounds: {}, tRange: { start: 0, end: 1000 },
      windAxisOverrides: [{ start: 200, end: 400 }],
    }],
    events: [], marks: [], pins: [], videos: [], reflections: [],
  };
}

test('serialize/deserialize: windAxisOverrides が保持される', () => {
  const obj = serializeProject(baseState());
  assert.deepEqual(obj.tracks[0].windAxisOverrides, [{ start: 200, end: 400 }]);
  const back = deserializeProject(obj);
  assert.deepEqual(back.tracks[0].windAxisOverrides, [{ start: 200, end: 400 }]);
});

test('deserialize: 旧データ(フィールド無し)は windAxisOverrides=[] にフォールバック', () => {
  const obj = serializeProject(baseState());
  delete obj.tracks[0].windAxisOverrides; // 旧形式を模す
  const back = deserializeProject(obj);
  assert.deepEqual(back.tracks[0].windAxisOverrides, []);
});

test('practiceDate が往復で保たれる', () => {
  const out = deserializeProject(serializeProject(sampleState(), { savedAt: 's' }));
  assert.equal(out.practiceDate, 1757217000000);
});

test('practiceDate 欠落(旧ファイル)は null', () => {
  const out = deserializeProject({ version: 1 });
  assert.equal(out.practiceDate, null);
});

test('practiceDate が数値でなければ null', () => {
  const out = deserializeProject({ version: 1, practiceDate: 'bad' });
  assert.equal(out.practiceDate, null);
});

test('deserialize: tRange が欠けていれば点列から補う（後方互換）', () => {
  // サーバ側の旧データ（buildTrack が tRange を付けていなかった版）を模す
  const obj = {
    version: 1,
    tracks: [{
      id: 'imp_old', name: '旧軌跡', color: '#e6194B', visible: true,
      points: [
        { t: 1000000, lat: 35.3, lon: 139.48 },
        { t: 1010000, lat: 35.31, lon: 139.49 },
        { t: 1020000, lat: 35.32, lon: 139.50 },
      ],
      bounds: { minLat: 35.3, maxLat: 35.32, minLon: 139.48, maxLon: 139.50 },
      // tRange なし（旧データ）
      windAxisOverrides: [],
    }],
    events: [], marks: [], pins: [], videos: [], reflections: [],
  };
  const out = deserializeProject(obj);
  const tr = out.tracks[0];
  assert.ok(tr.tRange, 'tRange が補完される');
  assert.equal(tr.tRange.start, 1000000, 'tRange.start = 最初の点の t');
  assert.equal(tr.tRange.end, 1020000, 'tRange.end = 最後の点の t');
});

test('deserialize: tRange が既にあれば点列から上書きしない', () => {
  const obj = {
    version: 1,
    tracks: [{
      id: 'imp_new', name: '新軌跡', color: '#3cb44b', visible: true,
      points: [
        { t: 2000000, lat: 35.3, lon: 139.48 },
        { t: 2050000, lat: 35.31, lon: 139.49 },
      ],
      bounds: { minLat: 35.3, maxLat: 35.31, minLon: 139.48, maxLon: 139.49 },
      tRange: { start: 2000000, end: 2050000 },
      windAxisOverrides: [],
    }],
    events: [], marks: [], pins: [], videos: [], reflections: [],
  };
  const out = deserializeProject(obj);
  assert.deepEqual(out.tracks[0].tRange, { start: 2000000, end: 2050000 });
});

test('deserialize: tRange 欠落・点列も空のトラックは tRange を null のまま補完しない', () => {
  const obj = {
    version: 1,
    tracks: [{
      id: 'imp_empty', name: '空軌跡', color: '#ffe119', visible: false,
      points: [],
      bounds: null,
      // tRange なし・点列も空
      windAxisOverrides: [],
    }],
    events: [], marks: [], pins: [], videos: [], reflections: [],
  };
  const out = deserializeProject(obj);
  // 点が無ければ tRange は設定できない → undefined のまま（または null）、エラーにならない
  assert.ok(!out.tracks[0].tRange, 'tRange は falsy のまま');
});

test('excludedIntervals: 保存・読込で往復し、不正な要素は保存時に落とす', () => {
  const st = sampleState();
  st.tracks[0].excludedIntervals = [
    { lo: 100, hi: 400, code: 'accuracy', extra: 1 },
    { lo: 500, hi: 500, code: 'speed' }, // 長さ0
    { lo: 600, hi: 700 }, // code なし
    null,
    { lo: 800, hi: 900, code: 'speed' },
  ];
  const saved = serializeProject(st, { savedAt: 's' });
  assert.deepEqual(saved.tracks[0].excludedIntervals, [
    { lo: 100, hi: 400, code: 'accuracy' },
    { lo: 800, hi: 900, code: 'speed' },
  ]);
  const out = deserializeProject(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(out.tracks[0].excludedIntervals, saved.tracks[0].excludedIntervals);
});

test('excludedIntervals: 項目のないトラック(旧データ)には書き出さない。空配列は書き出す', () => {
  const saved = serializeProject(sampleState(), { savedAt: 's' });
  assert.ok(!('excludedIntervals' in saved.tracks[0]));
  assert.ok(!('excludedIntervals' in deserializeProject(saved).tracks[0]));
  const st = sampleState();
  st.tracks[0].excludedIntervals = [];
  assert.deepEqual(serializeProject(st, { savedAt: 's' }).tracks[0].excludedIntervals, []);
});


const DS = JSON.parse(readFileSync(new URL('./fixtures/day-summary-v1.json', import.meta.url), 'utf8'));

test('daySummary が serialize→deserialize で往復する', () => {
  const out = deserializeProject(serializeProject({ ...sampleState(), daySummary: DS }));
  assert.deepEqual(out.daySummary, DS);
});

test('daySummary が無い・壊れている場合は null', () => {
  assert.equal(deserializeProject(serializeProject(sampleState())).daySummary, null);
  const obj = serializeProject(sampleState());
  assert.equal(deserializeProject({ ...obj, daySummary: { version: 99 } }).daySummary, null);
  assert.equal(deserializeProject({ ...obj, daySummary: 'x' }).daySummary, null);
  const noTacks = structuredClone(DS);
  delete noTacks.boats[0].tacks;
  assert.equal(deserializeProject({ ...obj, daySummary: noTacks }).daySummary, null);
});

test('保存JSONを読み直しても sourceKey は変わらない(開き直しで stale 扱いにならない)', () => {
  const state = sampleState();
  const reloaded = deserializeProject(JSON.parse(JSON.stringify(serializeProject(state))));
  assert.equal(daySummarySourceKey(reloaded.tracks), daySummarySourceKey(state.tracks));
});

test('serialize/deserialize: maneuverExclusions が保持され、旧データ(フィールド無し)は [] になる', () => {
  const st = baseState();
  st.tracks[0].maneuverExclusions = [{ start: 200, end: 400 }];
  const obj = serializeProject(st);
  assert.deepEqual(obj.tracks[0].maneuverExclusions, [{ start: 200, end: 400 }]);
  assert.deepEqual(deserializeProject(JSON.parse(JSON.stringify(obj))).tracks[0].maneuverExclusions, [{ start: 200, end: 400 }]);
  delete obj.tracks[0].maneuverExclusions;
  assert.deepEqual(deserializeProject(obj).tracks[0].maneuverExclusions, []);
});

test('旧動画の target は保存・読込で残り、sessionId つきのトラックは保存しない', () => {
  const st = sampleState();
  st.videos[0].target = { sessionId: 's_1', source: 'manual' };
  st.tracks.push({ id: 's_1', name: '101', sessionId: 's_1', visible: true, points: [], bounds: null });
  const saved = serializeProject(st, { savedAt: 's' });
  assert.deepEqual(saved.videos[0].target, { sessionId: 's_1', source: 'manual' });
  assert.deepEqual(saved.tracks.map((t) => t.id), ['a.csv']);
  assert.deepEqual(deserializeProject(saved).videos[0].target, { sessionId: 's_1', source: 'manual' });
  st.videos[0].target = undefined;
  assert.equal('target' in serializeProject(st, { savedAt: 's' }).videos[0], false);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMinutes, matchMember, parseMinutesDate, parseAiMinutes, buildMinutesSystemPrompt } from '../src/minutes.js';
import { legacyMemberList, orgRoster } from '../src/members.js';
import { LEGACY_MEMBERS } from './helpers/legacyMembers.js';

const ROSTER = legacyMemberList(LEGACY_MEMBERS);

const SAMPLE = `# 練習振り返り 議事録

## しろう（丁田しろう）
- **今日の目標**：ジャイブ。加えてクローズ・ランニングの艇速を安定させる。
- **課題**：強風クローズで起こしきれず、あまり何もせず走ってしまった。
- **発見**：北に強く吹いた時のランニングは何もしない方が速いのではと感じた。

## しちろう（辛島）
- **今日の目標**：リーチの閉じ具合の誤差をなくす。
- **課題**：閉じ過ぎていることが多かった。
- **発見**：特になし。

## たけこ
- **今日の目標**：追風のクルーワークを行うこと。
- **課題**：スピンが貼れず、原因を詰めたい。
- **取り組み**：午前・午後とも動画を撮影し学んだ。

## あきこ（例示）
- **今日の目標**：タックのタイミングを早く。
- **課題**：うねりの処理ができなかった。
- **今後**：ジャイブでロールをかけたい。`;

test('parseMinutes は ## 見出しごとにブロック分割し括弧内をヒントにする', () => {
  const blocks = parseMinutes(SAMPLE);
  assert.equal(blocks.length, 4);
  assert.equal(blocks[0].headerName, 'しろう');
  assert.equal(blocks[0].fullNameHint, '丁田しろう');
  assert.equal(blocks[2].headerName, 'たけこ');
  assert.equal(blocks[2].fullNameHint, null);
});

test('parseMinutes は目標/課題/発見ラベルを吸収する', () => {
  const b = parseMinutes(SAMPLE)[0];
  assert.match(b.goal, /ジャイブ/);
  assert.match(b.issue, /強風クローズ/);
  assert.match(b.discovery, /北に強く吹いた/);
});

test('parseMinutes は 今後/取り組み を discovery に集約する', () => {
  const blocks = parseMinutes(SAMPLE);
  const third = blocks[2];
  const fourth = blocks[3];
  assert.match(third.discovery, /動画を撮影/);   // 取り組み → discovery
  assert.match(fourth.discovery, /ロールをかけたい/); // 今後 → discovery
});

test('matchMember: 括弧フルネーム→姓→kana の順で名簿に解決する', () => {
  const roster = ROSTER;
  assert.equal(matchMember('しろう', '丁田しろう', roster).member.fullName, '丁田 四郎');
  assert.equal(matchMember('しちろう', '辛島', roster).member.fullName, '辛島 七郎');
  assert.equal(matchMember('たけこ', null, roster).member.fullName, '例題 竹子'); // kana
  assert.equal(matchMember('はじめ', null, roster).member.fullName, '甲野 一');     // kana
  assert.equal(matchMember('だれか', null, roster).member, null);                 // 未一致
});

// 実運用の議事録は Markdown 記号(##, -, **)を使わない素のテキストが多い。
const PLAIN = `しろう
今日の目標：ジャイブを安定させる。
課題：強風クローズで起こしきれず走ってしまった。
発見：北風ランニングは何もしない方が速い。
うめこ
今日の目標：全ての動作をスムーズに。
反省点：周期的な波を予測できなかった。
気づき：ポールを離すタイミングが分かった。`;

test('parseMinutes は素のテキスト(##/箇条書き/太字なし)を裸の名前見出しで分割する', () => {
  const blocks = parseMinutes(PLAIN);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].headerName, 'しろう');
  assert.equal(blocks[1].headerName, 'うめこ');
});

test('parseMinutes は素のテキストの 目標/課題/発見 ラベルを吸収する', () => {
  const b = parseMinutes(PLAIN)[0];
  assert.match(b.goal, /ジャイブを安定/);
  assert.match(b.issue, /強風クローズ/);
  assert.match(b.discovery, /北風ランニング/);
});

test('parseMinutes は 反省点→課題 / 気づき→発見 の別名を解決する', () => {
  const second = parseMinutes(PLAIN)[1];
  assert.match(second.issue, /周期的な波/);      // 反省点 → issue
  assert.match(second.discovery, /ポールを離す/); // 気づき → discovery
});

test('parseMinutes は全角半角コロン両対応、未知ラベルは無視', () => {
  const b = parseMinutes('## X（山田太郎）\n- **今日の目標**:半角コロン\n- **雑談**：無視される')[0];
  assert.equal(b.goal, '半角コロン');
  assert.equal(b.issue, '');
  assert.equal(b.discovery, '');
});

test('parseMinutesDate: 年ありスラッシュ + 時刻', () => {
  assert.deepEqual(parseMinutesDate('練習 2026/9/7 13:30 の記録'),
    { y: 2026, mo: 9, d: 7, h: 13, mi: 30 });
});

test('parseMinutesDate: ISO ハイフン(時刻なしは0:0)', () => {
  assert.deepEqual(parseMinutesDate('日付：2026-09-07'),
    { y: 2026, mo: 9, d: 7, h: 0, mi: 0 });
});

test('parseMinutesDate: 和暦表記 2026年9月7日 13時30分', () => {
  assert.deepEqual(parseMinutesDate('2026年9月7日 13時30分〜'),
    { y: 2026, mo: 9, d: 7, h: 13, mi: 30 });
});

test('parseMinutesDate: 年なしは defaultYear を補う', () => {
  assert.deepEqual(parseMinutesDate('9月7日の練習', { defaultYear: 2026 }),
    { y: 2026, mo: 9, d: 7, h: 0, mi: 0 });
});

test('parseMinutesDate: 年なしで defaultYear 無しは null', () => {
  assert.equal(parseMinutesDate('9月7日の練習'), null);
});

test('parseMinutesDate: 日付が無ければ null', () => {
  assert.equal(parseMinutesDate('今日は良い風でした', { defaultYear: 2026 }), null);
});

test('parseAiMinutes は名簿内 fullName の行を検証して返す', () => {
  const json = JSON.stringify([
    { fullName: '丁田 四郎', goal: 'g', issue: 'i', discovery: 'd', raw: 'r' },
  ]);
  const rows = parseAiMinutes(json, ROSTER);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { fullName: '丁田 四郎', goal: 'g', issue: 'i', discovery: 'd', raw: 'r' });
});

test('parseAiMinutes は名簿外 fullName を null にする', () => {
  const rows = parseAiMinutes(JSON.stringify([{ fullName: '存在 しない', goal: 'g' }]), ROSTER);
  assert.equal(rows[0].fullName, null);
  assert.equal(rows[0].goal, 'g');
  assert.equal(rows[0].issue, '');
});

test('parseAiMinutes は壊れた JSON で [] を返す(throw しない)', () => {
  assert.deepEqual(parseAiMinutes('これは JSON ではない'), []);
  assert.deepEqual(parseAiMinutes('{"not":"array"}'), []);
});

test('parseAiMinutes は非オブジェクト要素をスキップし文字列強制する', () => {
  const rows = parseAiMinutes(JSON.stringify([null, 5, { fullName: '丁田 四郎', goal: 42 }]), ROSTER);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].goal, ''); // 数値は文字列でないため空
});

test('buildMinutesSystemPrompt は全部員の fullName を含む', () => {
  const s = buildMinutesSystemPrompt(ROSTER);
  for (const m of ROSTER) assert.ok(s.includes(m.fullName), `${m.fullName} が無い`);
  assert.match(s, /JSON/);
});

test('matchMember: 組織の名簿(読み・姓が空の人を含む)。表示名で一致し、空の姓・読みは誰にでも一致しない', () => {
  const roster = orgRoster([{ userId: 'u1', name: 'Hanako' }, { userId: 'u2', name: '山田 太郎' }]);
  assert.equal(matchMember('山田', null, roster).member.id, 'u2'); // 姓
  assert.equal(matchMember('Hanako', null, roster).member.id, 'u1'); // 表示名(姓が空)
  assert.equal(matchMember('太郎', '山田太郎', roster).member.id, 'u2'); // フルネームのヒント
  assert.equal(matchMember('鈴木', null, roster).member, null); // 空の姓に引っかからない
  assert.equal(matchMember('', null, roster).member, null);
});

test('matchMember: 旧名簿の氏名で結び付いた人は、アカウント名の姓・名でも一致する', () => {
  const old = ROSTER[0];
  const roster = orgRoster([{ userId: 'u1', name: '佐々木 花子', legacyName: old.fullName }], LEGACY_MEMBERS);
  assert.equal(matchMember('佐々木', null, roster).member.fullName, old.fullName); // キーは旧名簿の氏名のまま
  assert.equal(matchMember('花子', null, roster).member.fullName, old.fullName);
  assert.equal(matchMember(old.family, null, roster).member.fullName, old.fullName); // 旧名簿の姓でも
});

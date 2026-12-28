import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  memberList, toHiragana, filterMembers, legacyMemberList, orgRoster, setMemberRoster, memberLabel,
} from '../src/members.js';
import { LEGACY_MEMBERS } from './helpers/legacyMembers.js';

const LEGACY = legacyMemberList(LEGACY_MEMBERS);

test('コードは名簿を持たない: 読み込む前の memberList と、引数なしの legacyMemberList・filterMembers は空', () => {
  assert.deepEqual(memberList(), []);
  assert.deepEqual(legacyMemberList(), []);
  assert.deepEqual(filterMembers(''), []);
  setMemberRoster(null);
  assert.deepEqual(memberList(), []);
});

test('legacyMemberList は渡された順に id(m0…)と fullName・displayName を付与する', () => {
  assert.equal(LEGACY.length, LEGACY_MEMBERS.length);
  assert.deepEqual(LEGACY[0], {
    id: 'm0', fullName: '甲野 一', displayName: '甲野 一', family: '甲野', given: '一', kana: 'はじめ',
  });
  assert.deepEqual(Object.keys(LEGACY[0]), ['id', 'fullName', 'displayName', 'family', 'given', 'kana']);
  assert.deepEqual(LEGACY.map((m) => m.id), LEGACY_MEMBERS.map((_, i) => `m${i}`));
});

test('memberList は写しを返す(呼び出し側の書き換えが名簿に残らない)', () => {
  try {
    setMemberRoster(LEGACY);
    memberList()[0].fullName = '書き換え';
    assert.equal(memberList()[0].fullName, '甲野 一');
  } finally {
    setMemberRoster(null);
  }
});

test('toHiragana はカタカナをひらがなに変換', () => {
  assert.equal(toHiragana('タロウ'), 'たろう');
  assert.equal(toHiragana('ジュンコ'), 'じゅんこ');
  assert.equal(toHiragana('たろう'), 'たろう'); // ひらがなはそのまま
});

test('filterMembers はひらがな前方一致で絞り込む', () => {
  const hits = filterMembers('は', LEGACY);
  assert.ok(hits.some((m) => m.given === '一'));
  assert.ok(!hits.some((m) => m.given === '二'));
});

test('filterMembers はカタカナ入力もひらがなに寄せる', () => {
  const hits = filterMembers('ハ', LEGACY);
  assert.ok(hits.some((m) => m.given === '一'));
});

test('filterMembers は漢字の下の名前でも一致', () => {
  const res = filterMembers('三郎', LEGACY);
  assert.ok(res.some((m) => m.given === '三郎'));
});

test('空クエリは全員返す', () => {
  assert.equal(filterMembers('', LEGACY).length, LEGACY_MEMBERS.length);
  assert.equal(filterMembers('  ', LEGACY).length, LEGACY_MEMBERS.length);
});

// ===== 組織の名簿(名前はダミー) =====

test('orgRoster: アカウント名を表示名・キーにし、空白で姓と名に分ける。名前の無い人・同じキーは除く', () => {
  const r = orgRoster([
    { userId: 'u1', name: '山田 太郎' },
    { userId: 'u2', name: 'Hanako' },
    { userId: 'u3', name: '  ' },
    { userId: 'u4', name: '山田 太郎' },
  ]);
  assert.deepEqual(r.map((m) => [m.id, m.fullName, m.displayName, m.family, m.given, m.kana]), [
    ['u1', '山田 太郎', '山田 太郎', '山田', '太郎', ''],
    ['u2', 'Hanako', 'Hanako', '', 'Hanako', ''],
  ]);
});

test('orgRoster: 旧名簿の氏名があればそれをキーにし(既存の記録を引き継ぐ)、従来の名簿の姓・名・読みを使う', () => {
  const old = LEGACY[0];
  const [m] = orgRoster([{ userId: 'u9', name: 'アカウント名', legacyName: old.fullName }], LEGACY_MEMBERS);
  assert.equal(m.fullName, old.fullName);
  assert.equal(m.displayName, 'アカウント名');
  assert.deepEqual([m.family, m.given, m.kana], [old.family, old.given, old.kana]);
  // 従来の名簿に無い旧名簿の氏名: キーはその名前、姓名はアカウント名から
  const [x] = orgRoster([{ userId: 'u8', name: '佐々木 次郎', legacyName: '旧 名前' }], LEGACY_MEMBERS);
  assert.deepEqual([x.fullName, x.displayName, x.family, x.given], ['旧 名前', '佐々木 次郎', '佐々木', '次郎']);
  // 従来の名簿が空(LEGACY_MEMBERS_JSON 未設定): キーは旧名簿の氏名のまま、姓名はアカウント名から
  const [y] = orgRoster([{ userId: 'u9', name: '佐々木 三郎', legacyName: old.fullName }]);
  assert.deepEqual([y.fullName, y.family, y.given, y.kana], [old.fullName, '佐々木', '三郎', '']);
});

test('setMemberRoster / memberList / memberLabel: 読み込んだ名簿を返し、null なら空に戻る', () => {
  try {
    setMemberRoster(orgRoster([{ userId: 'u1', name: '山田 太郎', legacyName: '旧 太郎' }]));
    assert.deepEqual(memberList().map((m) => m.fullName), ['旧 太郎']);
    assert.equal(memberLabel('旧 太郎'), '山田 太郎');
    assert.equal(memberLabel('名簿外'), '名簿外');
    setMemberRoster([]); // 空(組織に所属していないアカウント)は空のまま
    assert.deepEqual(memberList(), []);
    assert.equal(memberLabel('旧 太郎'), '旧 太郎');
  } finally {
    setMemberRoster(null);
  }
  assert.deepEqual(memberList(), []);
});

test('filterMembers: 組織の名簿でも、姓・名・表示名の前方一致。読みや姓が空の人は空文字で一致しない', () => {
  const list = orgRoster([{ userId: 'u1', name: '山田 太郎' }, { userId: 'u2', name: 'Hanako' }]);
  assert.deepEqual(filterMembers('山', list).map((m) => m.id), ['u1']);
  assert.deepEqual(filterMembers('太', list).map((m) => m.id), ['u1']);
  assert.deepEqual(filterMembers('Ha', list).map((m) => m.id), ['u2']);
  assert.deepEqual(filterMembers('x', list), []);
  assert.equal(filterMembers('', list).length, 2);
});

test('filterMembers: 旧名簿の氏名で結び付いた人は、アカウント名の名でも一致する', () => {
  const old = LEGACY[0];
  const list = orgRoster([{ userId: 'u1', name: '佐々木 花子', legacyName: old.fullName }], LEGACY_MEMBERS);
  assert.equal(filterMembers('花', list).length, 1);
  assert.equal(filterMembers('佐々', list).length, 1);
});

test('filterMembers: 英字は大文字・小文字を区別しない', () => {
  const list = orgRoster([{ userId: 'u1', name: 'Hanako Yamada' }]);
  assert.equal(filterMembers('ha', list).length, 1);
  assert.equal(filterMembers('YAM', list).length, 1);
});

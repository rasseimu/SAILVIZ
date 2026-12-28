// test/server-config.test.js
// 閲覧ゲート資格情報の env 解決。既定値の埋め込みを廃止し、本番では必須。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveViewGate, resolveLegacyMembers, legacyMembersWarning } from '../server/config.js';

test('env に両方あればそれを返す', () => {
  const r = resolveViewGate({ SAILVIZ_VIEW_USER: 'u', SAILVIZ_VIEW_PASSWORD: 'p' });
  assert.equal(r.viewUser, 'u');
  assert.equal(r.viewPassword, 'p');
});

test('未設定(非本番)は空文字で、旧既定値を漏らさない', () => {
  const r = resolveViewGate({});
  assert.equal(r.viewUser, '');
  assert.equal(r.viewPassword, '');
  assert.notEqual(r.viewUser, '芝浦工業大学体育会ヨット部');
  assert.notEqual(r.viewPassword, '6235');
});

test('本番で資格情報が欠けると throw', () => {
  assert.throws(() => resolveViewGate({ NODE_ENV: 'production' }), /必須/);
  assert.throws(() => resolveViewGate({ NODE_ENV: 'production', SAILVIZ_VIEW_USER: 'u' }), /必須/);
  assert.throws(() => resolveViewGate({ NODE_ENV: 'production', SAILVIZ_VIEW_PASSWORD: 'p' }), /必須/);
});

test('本番で両方あれば throw しない', () => {
  const r = resolveViewGate({ NODE_ENV: 'production', SAILVIZ_VIEW_USER: 'u', SAILVIZ_VIEW_PASSWORD: 'p' });
  assert.equal(r.viewUser, 'u');
  assert.equal(r.viewPassword, 'p');
});

// ---- 従来の名簿(LEGACY_MEMBERS_JSON)。氏名はすべて架空 ----
const legacyEnv = (v) => resolveLegacyMembers({ LEGACY_MEMBERS_JSON: typeof v === 'string' ? v : JSON.stringify(v) });
const taro = { family: '試験', given: '太郎', kana: 'たろう' };
const hana = { family: '見本', given: '花子', kana: '' };

test('LEGACY_MEMBERS_JSON: 未設定・空文字は空の名簿(異常ではない)', () => {
  assert.deepEqual(resolveLegacyMembers({}), { members: [], invalid: false });
  assert.deepEqual(legacyEnv(''), { members: [], invalid: false });
  assert.deepEqual(legacyEnv([]), { members: [], invalid: false });
});

test('LEGACY_MEMBERS_JSON: 並び順のまま 3 つのキーだけを取り出す(前後の空白は除く。kana は空でもよい)', () => {
  assert.deepEqual(legacyEnv([{ ...taro, family: ' 試験 ', id: 'x', fullName: 'y' }, hana]), { members: [taro, hana], invalid: false });
});

test('LEGACY_MEMBERS_JSON: 壊れた JSON・配列でない値は空の名簿(投げない)', () => {
  for (const v of ['{', 'abc', '{"family":"試験"}', '"試験"', 'null', '1']) {
    assert.deepEqual(legacyEnv(v), { members: [], invalid: true }, v);
  }
});

test('LEGACY_MEMBERS_JSON: 形の違う要素だけを落とす', () => {
  const bad = [null, 1, 'x', [], {}, { family: '試験', given: '太郎' }, { family: '', given: '太郎', kana: '' },
    { family: '試験', given: ' ', kana: '' }, { family: 1, given: '太郎', kana: '' }, { family: '試験', given: '太郎', kana: 1 }];
  assert.deepEqual(legacyEnv([taro, ...bad, hana]), { members: [taro, hana], invalid: true });
});

test('名簿の WARN: 壊れているときはどの環境でも、空は本番の DB 版だけ。値は出さない', () => {
  const warn = (nodeEnv, storage, v) => legacyMembersWarning({ nodeEnv, storage, ...legacyEnv(v) });
  assert.equal(warn('production', 'db', [taro]), null);
  assert.equal(warn('production', 'file', []), null);
  assert.equal(warn(undefined, 'db', ''), null);
  assert.match(warn('production', 'db', ''), /LEGACY_MEMBERS_JSON が未設定か空/);
  assert.match(warn('production', 'db', []), /LEGACY_MEMBERS_JSON が未設定か空/);
  for (const line of [warn(undefined, 'file', '試験 太郎'), warn('production', 'db', [taro, { family: '見本' }])]) {
    assert.match(line, /形が正しくありません/);
    assert.doesNotMatch(line, /試験|太郎|見本|\n/);
  }
});

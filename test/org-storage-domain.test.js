// test/org-storage-domain.test.js — 保存容量の上限の規則・設定・Stripe の形式・画面の文言。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GB, limitFor, storageState } from '../server/domain/orgStorage.js';
import { resolveStorageConfig } from '../server/config.js';
import { encodeForm } from '../server/stripeClient.js';
import { payingText, storageView } from '../src/account/logic.js';

test('limitFor', () => {
  const freeBytes = 10 * GB;
  assert.equal(limitFor({ freeBytes: null, status: 'active' }), null);
  assert.equal(limitFor({ freeBytes, unlimited: true }), null);
  assert.equal(limitFor({ freeBytes }), freeBytes);
  assert.equal(limitFor({ freeBytes, status: 'past_due' }), 100 * GB);
  assert.equal(limitFor({ freeBytes, status: 'unpaid' }), freeBytes);
  assert.equal(limitFor({ freeBytes, override: 200 * GB, status: 'active' }), 200 * GB);
  assert.equal(limitFor({ freeBytes, override: 0 }), 0);
});

test('storageState', () => {
  assert.equal(storageState(79, 100), 'ok');
  assert.equal(storageState(80, 100), 'near');
  assert.equal(storageState(9.85 * GB, 10 * GB), 'near');
  assert.equal(storageState(9.95 * GB, 10 * GB), 'full');
  assert.equal(storageState(99.8 * GB, 100 * GB), 'near');
  assert.equal(storageState(100, 100), 'full');
  assert.equal(storageState(1e15, null), 'ok');
});

test('resolveStorageConfig: off by default, own org unlimited, Stripe needs all three', () => {
  assert.deepEqual(resolveStorageConfig({}), { freeBytes: null, unlimitedOrgIds: [], stripe: null });
  const c = resolveStorageConfig({ STORAGE_FREE_GB: '10', MIGRATION_ORG_ID: 'o_a', STORAGE_UNLIMITED_ORG_IDS: 'o_b, o_c', STRIPE_SECRET_KEY: 'x' });
  assert.deepEqual(c, { freeBytes: 10 * GB, unlimitedOrgIds: ['o_a', 'o_b', 'o_c'], stripe: null });
  assert.throws(() => resolveStorageConfig({ STORAGE_FREE_GB: 'ten' }));
  const keys = { STRIPE_SECRET_KEY: 'x', STRIPE_WEBHOOK_SECRET: 'y', STRIPE_PRICE_ID: 'z', OPERATOR_EMAIL: 'op@example.test' };
  assert.equal(resolveStorageConfig(keys).stripe, null); // 販売者の名前が無ければ受け付けない
  assert.equal(resolveStorageConfig({ ...keys, SELLER_NAME: ' ' }).stripe, null);
  assert.equal(resolveStorageConfig({ ...keys, SELLER_NAME: 'テスト', OPERATOR_EMAIL: ' ' }).stripe, null); // 運営者が無ければ、終わったあとの分を消せない
  assert.equal(resolveStorageConfig({ ...keys, SELLER_NAME: 'テスト' }).stripe.priceId, 'z');
});

test('encodeForm', () => {
  assert.equal(decodeURIComponent(encodeForm({ a: { b: true }, c: [{ d: 2 }], e: null })), 'a[b]=true&c[0][d]=2');
});

test('storageView', () => {
  const s = { usedBytes: 8.5 * GB, limitBytes: 10 * GB, state: 'near' };
  const plan = { limitBytes: 100 * GB, priceYen: 500 };
  assert.equal(storageView(null, null), null);
  assert.equal(storageView({ usedBytes: GB, limitBytes: null, state: 'ok' }, null).percent, null);
  const member = storageView(s, null);
  assert.deepEqual([member.usage, member.percent, member.action, member.plan], ['8.5GB / 10GB', 85, null, '']);
  const admin = storageView(s, { available: true, plan, subscription: null });
  assert.equal(admin.action, 'checkout');
  assert.match(admin.plan, /100GB.*月 500 円/);
  const sub = { status: 'active', open: true, cancelAtPeriodEnd: false, periodEnd: Date.UTC(2027, 0, 31), mine: true };
  assert.equal(storageView(s, { available: true, plan, subscription: sub }).action, 'portal');
  assert.equal(storageView(s, { available: true, plan, subscription: { ...sub, mine: false } }).action, null);
  assert.match(storageView(s, { available: true, plan, subscription: { ...sub, cancelAtPeriodEnd: true } }).plan, /2027年1月31日 に終わります/);
  assert.equal(storageView(s, { available: true, plan, subscription: { ...sub, open: false, status: 'canceled' } }).action, 'checkout');
});

test('payingText: the state of the payment in one line', () => {
  const s = { orgName: 'A', status: 'active', cancelAtPeriodEnd: false, periodEnd: Date.UTC(2027, 0, 30) };
  assert.equal(payingText(s), '「A」: 次の更新日は 2027年1月30日');
  assert.equal(payingText({ ...s, cancelAtPeriodEnd: true }), '「A」: 2027年1月30日 に終わります。');
  assert.match(payingText({ ...s, status: 'past_due' }), /確認できません/);
});

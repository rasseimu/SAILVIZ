// test/blocks-domain.test.js — ブロックの入力検証(domain/blocks.js。純関数)と、隠す側の入口(blocking.js)。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateBlock, BLOCK_TARGET_TYPES, BLOCK_TARGET_ID_MAX } from '../server/domain/blocks.js';
import { blockedOf } from '../server/blocking.js';

test('validateBlock: targetType は race・video・comment、targetId は 1〜200 字の文字列だけ通る', () => {
  assert.deepEqual(BLOCK_TARGET_TYPES, ['race', 'video', 'comment', 'photo']);
  for (const t of BLOCK_TARGET_TYPES) {
    assert.deepEqual(validateBlock({ targetType: t, targetId: 'x' }), { ok: true, value: { targetType: t, targetId: 'x' } });
  }
  assert.equal(validateBlock({ targetType: 'race', targetId: 'x'.repeat(BLOCK_TARGET_ID_MAX) }).ok, true);
  // 余計なキー(相手の userId など)は値に入れない
  assert.deepEqual(validateBlock({ targetType: 'race', targetId: 'x', userId: 'u1', blockedUserId: 'u2' }).value, { targetType: 'race', targetId: 'x' });
  const bads = [null, undefined, 'x', 5, [], {}, { targetType: 'race' }, { targetId: 'x' }, { targetType: 'day', targetId: 'x' }, { targetType: 'user', targetId: 'x' },
    { targetType: 'race', targetId: '' }, { targetType: 'race', targetId: 1 }, { targetType: 'race', targetId: null }, { targetType: 'race', targetId: 'x'.repeat(BLOCK_TARGET_ID_MAX + 1) }];
  for (const b of bads) {
    const r = validateBlock(b);
    assert.equal(r.ok, false, JSON.stringify(b));
    assert.equal(typeof r.message, 'string');
  }
});

test('blockedOf: ctx.getBlocked があればその Set、無ければ空の Set(何も隠さない)', () => {
  const s = new Set(['u1']);
  assert.equal(blockedOf({ getBlocked: () => s }), s);
  const none = blockedOf({});
  assert.ok(none instanceof Set);
  assert.equal(none.size, 0);
  assert.notEqual(blockedOf({}), none, '呼ぶたびに新しい Set(共有して書き換えられない)');
});

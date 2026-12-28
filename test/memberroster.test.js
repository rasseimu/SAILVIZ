// loadMemberRoster: サーバーの名簿を読む。読めなくても例外を出さず、名簿は今のまま(最初は空)。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadMemberRoster } from '../src/memberroster.js';
import { memberList, setMemberRoster } from '../src/members.js';

const MEMBER = { id: 'm0', fullName: '試験 太郎', displayName: '試験 太郎', family: '試験', given: '太郎', kana: 'たろう' };

async function withFetch(fake, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = fake;
  try { await fn(); } finally { globalThis.fetch = real; setMemberRoster(null); }
}
const reply = (status, body) => async () => ({ ok: status < 400, status, json: async () => body });

test('読み込めないとき(401・通信失敗・壊れた本文・配列でない)は false で、名簿は空のまま', async () => {
  const fakes = [
    reply(401, { error: 'unauthorized' }),
    async () => { throw new TypeError('network'); },
    async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad'); } }),
    reply(200, { error: 'x' }),
  ];
  for (const fake of fakes) {
    await withFetch(fake, async () => {
      assert.equal(await loadMemberRoster(), false);
      assert.deepEqual(memberList(), []);
    });
  }
});

test('読み込めれば memberList がサーバーの名簿になり、あとで失敗しても残る', async () => {
  const paths = [];
  await withFetch(async (path) => { paths.push(path); return reply(200, [MEMBER])(); }, async () => {
    assert.equal(await loadMemberRoster(), true);
    assert.deepEqual(memberList(), [MEMBER]);
    assert.deepEqual(paths, ['/api/members']);
    globalThis.fetch = reply(500, {});
    assert.equal(await loadMemberRoster(), false);
    assert.deepEqual(memberList(), [MEMBER]);
  });
});

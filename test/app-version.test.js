import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  APP_STORE_ID, LOOKUP_URL, compareVersions, createAppVersionService, parseLookup, requiredVersion,
} from '../server/appVersionService.js';
import { createApi } from '../server/api.js';

const HOUR = 3600_000;
const store = (version, minimumOsVersion = '15.0') => ({ resultCount: 1, results: [{ trackId: APP_STORE_ID, version, minimumOsVersion }] });

async function setup({ body = store('1.2.0'), file, enabled } = {}) {
  const ctx = { t: 1_800_000_000_000, body, calls: [], logs: [] };
  ctx.file = file ?? join(await mkdtemp(join(tmpdir(), 'sv-appver-')), 'app-version.json');
  ctx.make = () => createAppVersionService({
    file: ctx.file, enabled, now: () => ctx.t, log: (m) => ctx.logs.push(m),
    fetch: async (url) => {
      ctx.calls.push(url);
      if (ctx.body instanceof Error) throw ctx.body;
      return new Response(JSON.stringify(ctx.body), { status: ctx.status ?? 200 });
    },
  });
  ctx.svc = ctx.make();
  // 1 回見て、裏の確認が終わってからの答え。
  ctx.look = async () => { await ctx.svc.get(); await ctx.svc.settled(); return ctx.svc.get(); };
  return ctx;
}

test('compareVersions: 数として比べ、足りない桁は 0', () => {
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('1.2', '1.2.0'), 0);
  assert.equal(compareVersions('1.2.0', '1.2.1'), -1);
});

test('parseLookup: 自分のアプリの版だけを読む。空はストアに無い、形違いは throw', () => {
  assert.deepEqual(parseLookup(store('1.2.0', '15.0')), { version: '1.2.0', minOs: '15.0' });
  assert.equal(parseLookup({ resultCount: 0, results: [] }), null);
  for (const bad of [null, {}, { results: [{ trackId: 1, version: '9.9.9' }] }, store('1.2.0-beta'), store(undefined)]) {
    assert.throws(() => parseLookup(bad));
  }
});

test('requiredVersion: 待つ時間がたった版のうち最新', () => {
  const seen = [{ version: '1.2.0', at: 0 }, { version: '1.10.0', at: 5 }, { version: '1.9.0', at: 5 }, { version: '2.0.0', at: 50 }];
  assert.equal(requiredVersion(seen, 9, 10), null);
  assert.equal(requiredVersion(seen, 20, 10), '1.10.0');
});

test('新しい版は、公開を確認して 24 時間たつまで必須にしない', async () => {
  const c = await setup();
  assert.equal((await c.look()).required, null);
  assert.deepEqual(c.calls, [LOOKUP_URL]);
  c.t += 24 * HOUR - 1;
  assert.equal((await c.look()).required, null);
  c.t += 1;
  assert.deepEqual(await c.look(), { required: '1.2.0', minOs: '15.0' });
});

test('続けて公開しても、先の版が必須になるのは遅れない', async () => {
  const c = await setup();
  await c.look();
  c.t += 20 * HOUR; c.body = store('1.2.1'); await c.look();
  c.t += 4 * HOUR;
  assert.equal((await c.look()).required, '1.2.0');
  c.t += 20 * HOUR;
  assert.equal((await c.look()).required, '1.2.1');
});

test('古い版の情報が返っても、必須の版は下がらず、時刻も数え直さない', async () => {
  const c = await setup();
  await c.look();
  c.t += 2 * HOUR; c.body = store('1.2.1'); await c.look();
  c.t += 2 * HOUR; c.body = store('1.2.0'); await c.look();
  c.t += 22 * HOUR; c.body = store('1.2.1');
  assert.equal((await c.look()).required, '1.2.1');
});

test('再起動しても覚えている。壊れたファイルは最初から', async () => {
  const c = await setup();
  await c.look();
  c.t += 24 * HOUR;
  c.svc = c.make();
  assert.equal((await c.svc.get()).required, '1.2.0', '確認を待たずに答える');
  await c.svc.settled();
  assert.equal(JSON.parse(await readFile(c.file, 'utf8')).seen.length, 1);
  await writeFile(c.file, '{broken');
  c.svc = c.make();
  assert.equal((await c.look()).required, null);
});

test('ストアから無くなったら必須にしない。戻れば元どおり', async () => {
  const c = await setup();
  await c.look();
  c.t += 25 * HOUR; c.body = { resultCount: 0, results: [] };
  assert.equal((await c.look()).required, null);
  c.t += 2 * HOUR; c.body = store('1.2.0');
  assert.equal((await c.look()).required, '1.2.0');
});

test('調べられないときは前の答えのまま、10 分後に調べ直す', async () => {
  const c = await setup();
  await c.look();
  c.t += 25 * HOUR; c.body = new Error('down');
  assert.equal((await c.look()).required, '1.2.0');
  assert.equal(c.logs.length, 1);
  assert.equal(c.calls.length, 2);
  c.t += HOUR / 6; c.body = store('1.2.0');
  await c.look();
  assert.equal(c.calls.length, 3);
  c.t += HOUR - 1; await c.look();
  assert.equal(c.calls.length, 3, '1 時間は調べ直さない');
});

test('同時に来ても 1 回だけ調べる', async () => {
  const c = await setup();
  await Promise.all([c.svc.get(), c.svc.get(), c.svc.get()]);
  await c.svc.settled();
  assert.equal(c.calls.length, 1);
});

test('off なら調べず、何も必須にしない', async () => {
  const c = await setup({ enabled: false });
  assert.deepEqual(await c.look(), { required: null, minOs: null });
  assert.equal(c.calls.length, 0);
});

test('GET /api/app-version: ログインなしで読める。設定が無ければ null', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'sv-appver-api-'));
  const ask = async (appVersion) => {
    const api = createApi({ dataDir, token: 't', viewUser: 'u', viewPassword: 'p', appVersion });
    const srv = createServer(async (req, res) => { if (!(await api(req, res))) res.writeHead(404).end(); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/app-version`);
      return [r.status, await r.json()];
    } finally { srv.close(); }
  };
  assert.deepEqual(await ask({ get: async () => ({ required: '1.2.2', minOs: '15.0' }) }), [200, { required: '1.2.2', minOs: '15.0' }]);
  assert.deepEqual(await ask(undefined), [200, { required: null, minOs: null }]);
});

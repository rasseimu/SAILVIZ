// test/org-billing-api.test.js — 組織の保存容量の上限と支払い(025)。R2・Stripe は偽物。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { startApi, skip, T0, clock } from './helpers/apiHarness.js';
import { createStubMailer } from '../server/mail.js';

const MB = 1_000_000; const GB = 1000 * MB;
const DAY = 86_400_000;
const r2 = {
  accountId: 'acc', bucket: 'bkt', accessKeyId: 'AK', secretAccessKey: 'SK',
  // HEAD: 大きい絵は 900、小さい絵は 100 バイト(写真の確定で使う)。
  fetch: async (u, init) => (init.method === 'HEAD' ? new Response(null, { headers: { 'content-length': String(u).includes('_s.jpg') ? '100' : '900' } }) : init.method === 'POST' ? new Response('<R><UploadId>UP</UploadId></R>') : new Response(null, { status: 204 })),
};

function fakeStripe() {
  const st = { calls: [], checkouts: new Map(), subs: new Map(), down: false, n: 0 };
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status });
  const fetch = async (url, init) => {
    const path = new URL(url).pathname.replace('/v1', '');
    const body = Object.fromEntries(new URLSearchParams(init.body ?? ''));
    st.calls.push({ method: init.method, path, body, auth: init.headers.authorization });
    if (st.down) return json({ error: { code: 'x' } }, 500);
    let m;
    if (path === '/checkout/sessions') {
      const c = { id: `cs_${++st.n}`, status: 'open', url: `https://checkout.test/${st.n}`, subscription: null, body };
      st.checkouts.set(c.id, c); return json(c);
    }
    if ((m = /^\/checkout\/sessions\/([^/]+)(\/expire)?$/.exec(path))) {
      const c = st.checkouts.get(m[1]);
      if (!c) return json({ error: {} }, 404);
      if (m[2]) { if (c.status !== 'open') return json({ error: {} }, 400); c.status = 'expired'; }
      return json(c);
    }
    if ((m = /^\/subscriptions\/([^/]+)$/.exec(path))) {
      const s = st.subs.get(m[1]);
      if (init.method === 'DELETE') s.status = 'canceled';
      if (init.method === 'POST') s.cancel_at_period_end = body.cancel_at_period_end === 'true';
      return json(s);
    }
    if (path === '/billing_portal/sessions') return json({ url: 'https://portal.test/' });
    return json({ error: {} }, 404);
  };
  // 申し込みの画面で支払いを済ませる。
  const pay = (csId, over = {}) => {
    const c = st.checkouts.get(csId);
    const id = `sub_${csId}`;
    st.subs.set(id, {
      id, customer: 'cus_1', status: 'active', cancel_at_period_end: false, items: { data: [{ current_period_end: 5000 }] },
      metadata: { org_id: c.body['subscription_data[metadata][org_id]'], payer_user_id: c.body['subscription_data[metadata][payer_user_id]'] }, ...over,
    });
    Object.assign(c, { status: 'complete', subscription: id });
    return id;
  };
  return { st, fetch, pay };
}

const SECRET = 'whsec_test';
const setup = async ({ freeBytes = 10 * GB, stripe = true, unlimited = () => [] } = {}) => {
  const s = fakeStripe(); const mailer = createStubMailer(); const unlimitedOrgIds = [];
  const t = await startApi({
    r2, mailer,
    storageConfig: { freeBytes, unlimitedOrgIds, stripe: stripe ? { secretKey: 'sk_test', webhookSecret: SECRET, priceId: 'price_1', fetch: s.fetch } : null },
  });
  const a = t.mkUser(); const b = t.mkUser(); const out = t.mkUser();
  const org = t.mkOrg(a, b);
  let n = 0;
  const post = (me, sizeBytes, orgId = org.id) => t.call('POST', '/api/videos', me.tok, { orgId, practiceDate: '2026-10-26', originalName: `V${++n}.MOV`, recordedAt: T0 + n, durationS: 1, sizeBytes });
  const add = (sizeBytes, over = {}) => t.videos.create({
    id: `v${++n}`, orgId: org.id, practiceDate: '2026-10-26', uploaderUserId: a.user.id, originalName: `A${n}`, recordedAt: T0 + n, durationS: 1, sizeBytes, status: 'ready', createdAt: clock, ...over,
  });
  const storage = async (me = a) => (await t.call('GET', `/api/orgs/${org.id}/storage`, me.tok)).json();
  const billing = async (me = a, qs = '') => (await t.call('GET', `/api/orgs/${org.id}/billing${qs}`, me.tok)).json();
  const checkout = (me = a) => t.call('POST', `/api/orgs/${org.id}/billing/checkout`, me.tok, {});
  const event = (type, object, { secret = SECRET, at = clock } = {}) => {
    const payload = JSON.stringify({ type, data: { object } }); const ts = Math.floor(at / 1000);
    const sig = createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex');
    return fetch(`${t.base}/api/stripe/webhook`, { method: 'POST', body: payload, headers: { 'stripe-signature': `t=${ts},v1=${sig}` } });
  };
  return { t, s, mailer, a, b, out, org, unlimitedOrgIds, post, add, storage, billing, checkout, event };
};
const run = (name, opts, fn) => test(name, { skip }, async () => { const c = await setup(opts); try { await fn(c); } finally { await c.t.close(); } });

run('no STORAGE_FREE_GB: usage only, nothing is refused', { freeBytes: null }, async ({ add, storage, post, a, billing }) => {
  add(500 * GB);
  assert.deepEqual(await storage(), { usedBytes: 500 * GB, limitBytes: null, state: 'ok' });
  assert.equal((await post(a, MB)).status, 200);
  assert.equal((await billing()).available, false);
});

run('storage: members only, counts ready and recent uploads', {}, async ({ t, org, out, b, add, storage }) => {
  assert.equal((await t.call('GET', `/api/orgs/${org.id}/storage`, out.tok)).status, 404);
  assert.equal((await t.call('GET', `/api/orgs/${org.id}/storage`, null)).status, 401);
  add(3 * GB); add(GB, { status: 'uploading' }); add(GB, { status: 'failed' }); add(GB, { status: 'uploading', createdAt: clock - 8 * DAY });
  assert.deepEqual(await storage(b), { usedBytes: 4 * GB, limitBytes: 10 * GB, state: 'ok' });
});

run('a video that does not fit is refused, exact fit is accepted, deleting frees space', {}, async ({ t, a, post, add, storage }) => {
  const v = add(9 * GB);
  const r = await post(a, GB + 1);
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error.code, 'storage_full');
  assert.equal((await post(a, GB)).status, 200);
  assert.equal((await storage()).state, 'full');
  assert.equal((await post(a, 1)).status, 409);
  assert.equal((await t.call('DELETE', `/api/videos/${v.id}`, a.tok)).status, 200);
  assert.equal((await post(a, GB)).status, 200);
});

run('resuming a registered upload works when full; restart may not grow past the limit', {}, async ({ t, a, org, add }) => {
  const body = { orgId: org.id, practiceDate: '2026-10-26', originalName: 'X.MOV', recordedAt: T0, durationS: 1, sizeBytes: GB };
  const { video } = await (await t.call('POST', '/api/videos', a.tok, body)).json();
  add(9 * GB);
  assert.equal((await t.call('POST', `/api/videos/${video.id}/restart`, a.tok, { sizeBytes: GB, durationS: 1 })).status, 200);
  assert.equal((await t.call('POST', `/api/videos/${video.id}/restart`, a.tok, { sizeBytes: GB + 1, durationS: 1 })).status, 409);
  assert.equal(t.videos.get(video.id).sizeBytes, GB);
});

run('two uploads at the same moment cannot both take the last space', {}, async ({ a, post, add }) => {
  add(9 * GB);
  const rs = await Promise.all([post(a, GB), post(a, GB)]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409]);
});

run('unlimited orgs and per-org limits', {}, async ({ t, org, a, unlimitedOrgIds, add, storage, post }) => {
  add(20 * GB);
  t.db.prepare('INSERT INTO org_storage (org_id, limit_bytes) VALUES (?, ?)').run(org.id, 30 * GB);
  assert.equal((await storage()).limitBytes, 30 * GB);
  assert.equal((await post(a, 11 * GB)).status, 409);
  assert.deepEqual(unlimitedOrgIds, []);
});

run('admins get one mail near the limit and one when full; no price in it', {}, async ({ t, a, add, post, mailer }) => {
  const v = add(9 * GB);
  assert.equal((await post(a, 2 * GB)).status, 409);
  assert.equal((await post(a, 2 * GB)).status, 409);
  const mails = mailer.sent.filter((m) => m.kind.startsWith('storage'));
  assert.deepEqual(mails.map((m) => [m.to, m.kind]), [[a.user.email, 'storage_full']]);
  assert.match(mails[0].text, /9\.0GB \/ 10\.0GB/);
  assert.match(mails[0].text, /account#org/);
  await t.call('DELETE', `/api/videos/${v.id}`, a.tok); // 空いたので、次はまた知らせる
  add(9 * GB); await post(a, 2 * GB);
  assert.equal(mailer.sent.filter((m) => m.kind === 'storage_full').length, 2);
});

run('billing is for admins only', {}, async ({ t, org, a, b, out, billing, checkout }) => {
  assert.equal((await checkout(b)).status, 403);
  assert.equal((await checkout(out)).status, 404);
  assert.equal((await t.call('GET', `/api/orgs/${org.id}/billing`, b.tok)).status, 403);
  assert.deepEqual(await billing(a), { available: true, plan: { limitBytes: 100 * GB, priceYen: 500 }, subscription: null });
});

run('without Stripe settings checkout is 503', { stripe: false }, async ({ checkout, billing, event }) => {
  assert.equal((await checkout()).status, 503);
  assert.equal((await billing()).available, false);
  assert.equal((await event('x', {})).status, 503);
});

run('pay → webhook → 100GB; ended → back to the free limit and nothing is deleted', {}, async ({ t, s, a, org, add, storage, billing, checkout, event, post }) => {
  add(10 * GB);
  assert.equal((await (await checkout()).json()).url, 'https://checkout.test/1');
  const c = s.st.calls.find((x) => x.path === '/checkout/sessions').body;
  assert.equal(c.mode, 'subscription'); assert.equal(c['line_items[0][price]'], 'price_1'); assert.equal(c.customer_email, a.user.email);
  const sub = s.pay('cs_1');
  assert.equal((await event('checkout.session.completed', { mode: 'subscription', subscription: sub }, { secret: 'wrong' })).status, 400);
  assert.equal((await event('checkout.session.completed', { mode: 'subscription', subscription: sub }, { at: clock - 3600_000 })).status, 400);
  assert.equal((await storage()).limitBytes, 10 * GB);
  assert.equal((await event('checkout.session.completed', { mode: 'subscription', subscription: sub })).status, 200);
  assert.equal((await storage()).limitBytes, 100 * GB);
  assert.deepEqual((await billing()).subscription, { status: 'active', open: true, cancelAtPeriodEnd: false, periodEnd: 5_000_000, mine: true });
  assert.equal((await post(a, GB)).status, 200);
  assert.equal((await checkout()).status, 409);

  s.st.subs.get(sub).status = 'canceled';
  assert.equal((await event('customer.subscription.deleted', { id: sub })).status, 200);
  assert.deepEqual(await storage(), { usedBytes: 11 * GB, limitBytes: 10 * GB, state: 'full' });
  assert.equal((await post(a, 1)).status, 409);
  assert.equal(t.videos.listByDay(org.id, '2026-10-26').length, 2);
  assert.equal((await checkout()).status, 200); // また申し込める
});

run('returning from checkout picks up the payment even if the webhook is late', {}, async ({ s, checkout, billing, storage }) => {
  await checkout(); s.pay('cs_1');
  assert.equal((await billing()).subscription, null);
  assert.equal((await billing(undefined, '?refresh=1')).subscription.status, 'active');
  assert.equal((await storage()).limitBytes, 100 * GB);
});

run('a second checkout closes the first; if the first was paid, no second one opens', {}, async ({ s, checkout }) => {
  await Promise.all([checkout(), checkout()]);
  assert.deepEqual([...s.st.checkouts.values()].map((c) => c.status), ['expired', 'open']);
  s.pay('cs_2');
  assert.equal((await checkout()).status, 409);
  assert.equal(s.st.checkouts.size, 2);
});

run('Stripe down: checkout 502, webhook 500 so that Stripe retries', {}, async ({ s, checkout, event }) => {
  await checkout(); const sub = s.pay('cs_1');
  s.st.down = true;
  assert.equal((await checkout()).status, 502);
  assert.equal((await event('customer.subscription.updated', { id: sub })).status, 500);
});

run('a late event about an old subscription does not end the new one', {}, async ({ s, checkout, event, storage }) => {
  await checkout(); const old = s.pay('cs_1'); await event('customer.subscription.updated', { id: old });
  s.st.subs.get(old).status = 'canceled'; await event('customer.subscription.deleted', { id: old });
  await checkout(); const cur = s.pay('cs_2'); await event('customer.subscription.created', { id: cur });
  await event('customer.subscription.updated', { id: old });
  assert.equal((await storage()).limitBytes, 100 * GB);
});

run('portal: only the person who pays', {}, async ({ t, org, s, a, b, checkout, event }) => {
  const portal = (me) => t.call('POST', `/api/orgs/${org.id}/billing/portal`, me.tok, {});
  assert.equal((await portal(a)).status, 404);
  await checkout(); await event('customer.subscription.created', { id: s.pay('cs_1') });
  t.accounts.addOrgAdmin(org.id, b.user.id);
  assert.equal((await portal(b)).status, 403);
  assert.equal((await (await portal(a)).json()).url, 'https://portal.test/');
});

run('when the payer deletes the account, the subscription stops at the period end', {}, async ({ t, s, a, org, checkout, event }) => {
  const { hashPassword } = await import('../server/domain/password.js');
  t.accounts.updateUser(a.user.id, { passwordHash: await hashPassword('pw-synthetic-1') });
  await checkout(); const sub = s.pay('cs_1'); await event('customer.subscription.created', { id: sub });
  s.st.down = true; // そのときは失敗しても、あとの知らせで止める
  assert.equal((await t.call('DELETE', '/api/me', a.tok, { password: 'pw-synthetic-1' })).status, 200);
  s.st.down = false;
  await event('customer.subscription.updated', { id: sub });
  assert.equal(s.st.subs.get(sub).cancel_at_period_end, true);
  assert.equal(t.orgBilling.getBilling(org.id).cancelAtPeriodEnd, true);
  assert.deepEqual(t.orgBilling.listOrphans(), []);
});

run('an old unfinished upload is counted again when it is restarted', {}, async ({ t, a, add, storage }) => {
  const old = add(6 * GB, { status: 'uploading', createdAt: clock - 8 * DAY, r2Key: 'videos/old.mp4', r2UploadId: 'UP' });
  add(3 * GB);
  assert.equal((await storage()).usedBytes, 3 * GB);
  const restart = (sizeBytes) => t.call('POST', `/api/videos/${old.id}/restart`, a.tok, { sizeBytes, durationS: 1 });
  assert.equal((await restart(8 * GB)).status, 409);
  assert.equal((await restart(6 * GB)).status, 200);
  assert.equal((await storage()).usedBytes, 9 * GB);
  assert.equal((await restart(6 * GB)).status, 200);
  assert.equal((await restart(8 * GB)).status, 409);
});

run('two restarts at the same time cannot pass the limit together', {}, async ({ t, a, add, storage }) => {
  const vs = [1, 2].map(() => add(6 * GB, { status: 'uploading', createdAt: clock - 8 * DAY, r2Key: 'videos/x.mp4', r2UploadId: 'UP' }));
  const rs = await Promise.all(vs.map((v) => t.call('POST', `/api/videos/${v.id}/restart`, a.tok, { sizeBytes: 6 * GB, durationS: 1 })));
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await storage()).usedBytes, 6 * GB);
});

run('one video too big for a half-empty org sends no mail', {}, async ({ a, add, post, mailer }) => {
  add(5 * GB);
  assert.equal((await post(a, 6 * GB)).status, 409);
  assert.deepEqual(mailer.sent.filter((m) => m.kind.startsWith('storage')), []);
});

run('a payer who left the org can still see and manage the payment', {}, async ({ t, s, a, b, org, checkout, event }) => {
  await checkout(); await event('customer.subscription.created', { id: s.pay('cs_1') });
  t.accounts.addOrgAdmin(org.id, b.user.id);
  t.db.prepare('DELETE FROM org_admins WHERE org_id = ? AND user_id = ?').run(org.id, a.user.id);
  t.db.prepare('DELETE FROM org_members WHERE org_id = ? AND user_id = ?').run(org.id, a.user.id);
  assert.equal((await t.call('GET', `/api/orgs/${org.id}/storage`, a.tok)).status, 404);
  const mine = async (me) => (await (await t.call('GET', '/api/billing/mine', me.tok)).json()).subscriptions;
  assert.deepEqual((await mine(a)).map((x) => [x.orgId, x.status]), [[org.id, 'active']]);
  assert.deepEqual(await mine(b), []);
  assert.equal((await t.call('GET', '/api/billing/mine', null)).status, 401);
  assert.equal((await t.call('POST', `/api/orgs/${org.id}/billing/portal`, a.tok, {})).status, 200);
});

run('a failed payment of a deleted payer ends at once, so it is not charged later', {}, async ({ t, s, a, org, checkout, event }) => {
  await checkout(); const sub = s.pay('cs_1', { status: 'past_due' }); await event('customer.subscription.created', { id: sub });
  t.db.prepare('UPDATE users SET deleted_at = ? WHERE id = ?').run(clock, a.user.id);
  await event('customer.subscription.updated', { id: sub });
  assert.equal(s.st.subs.get(sub).status, 'canceled');
  assert.equal(t.orgBilling.getBilling(org.id).status, 'canceled');
});

run('photos count together with videos: refused at the limit, resuming works, deleting frees space', { freeBytes: 10_000 }, async ({ t, a, b, org, add, storage }) => {
  const reg = (n, over = {}) => t.call('POST', '/api/photos', a.tok, { orgId: org.id, practiceDate: '2026-10-26', originalName: `P${n}.JPG`, takenAt: T0 + n, width: 4, height: 3, sizeBytes: 900, thumbBytes: 100, ...over });
  add(8000);
  const first = await (await reg(1)).json();
  assert.equal((await storage()).usedBytes, 9000);
  assert.equal((await reg(2)).status, 200); // ちょうど上限
  assert.deepEqual(await storage(b), { usedBytes: 10_000, limitBytes: 10_000, state: 'full' });
  const refused = await reg(3, { sizeBytes: 1, thumbBytes: 1 });
  assert.equal(refused.status, 409); assert.equal((await refused.json()).error.code, 'storage_full');
  assert.equal((await t.call('POST', '/api/videos', a.tok, { orgId: org.id, practiceDate: '2026-10-26', originalName: 'V.MOV', recordedAt: T0, durationS: 1, sizeBytes: 1 })).status, 409);
  // 送りかけの続き・やり直し・確定は、増えなければ受け付ける。
  assert.equal((await reg(1)).status, 200);
  const act = (what, body) => t.call('POST', `/api/photos/${first.photo.id}/${what}`, a.tok, body);
  const size = { width: 4, height: 3, sizeBytes: 900, thumbBytes: 100 };
  assert.equal((await act('restart', { ...size, sizeBytes: 901 })).status, 409);
  assert.equal((await act('restart', size)).status, 200);
  assert.equal((await act('complete')).status, 200);
  assert.equal((await act('complete')).status, 200);
  assert.equal((await storage()).usedBytes, 10_000);
  assert.equal((await t.call('DELETE', `/api/photos/${first.photo.id}`, a.tok)).status, 200);
  assert.equal((await storage()).usedBytes, 9000);
  assert.equal((await reg(4)).status, 200);
});

run('a photo left unfinished for a day is not counted, and cannot be finished past the limit', { freeBytes: 10_000 }, async ({ t, a, org, add, storage }) => {
  const p = t.photos.create({ id: 'p1', orgId: org.id, practiceDate: '2026-10-26', uploaderUserId: a.user.id, originalName: 'P.JPG', takenAt: T0, width: 4, height: 3,
    sizeBytes: 900, thumbBytes: 100, r2Key: 'photos/p1.jpg', thumbKey: 'photos/p1_s.jpg', createdAt: clock - DAY });
  const v = add(9500);
  assert.equal((await storage()).usedBytes, 9500);
  assert.equal((await t.call('POST', `/api/photos/${p.id}/complete`, a.tok)).status, 409);
  assert.equal(t.photos.get(p.id).status, 'uploading');
  t.videos.deleteWithPurge(v.id, clock);
  assert.equal((await t.call('POST', `/api/photos/${p.id}/complete`, a.tok)).status, 200);
  assert.equal((await storage()).usedBytes, 1000);
});

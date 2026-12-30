// test/org-cleanup.test.js — 契約が終わった組織の、上限を超えた分を消す(026)。R2・Stripe は偽物。合成データのみ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip } from './helpers/apiHarness.js';
import { createOrgStorageService } from '../server/orgStorageService.js';
import { createStubMailer } from '../server/mail.js';
import { deadlineFor, deadlineText, endingAt, paidUntil, phaseAt, pickForCleanup } from '../server/domain/orgCleanup.js';
import { cleanupView, storageView } from '../src/account/logic.js';

const GB = 1_000_000_000; const DAY = 86_400_000; const H = 3600_000;
const jst = (m, d, h = 0) => Date.UTC(2027, m - 1, d, h - 9);
const START = jst(1, 1, 12); const END = jst(2, 1, 12); // 支払った期間
const sub = (over = {}) => ({ id: 'sub_1', status: 'active', items: { data: [{ current_period_start: START / 1000, current_period_end: END / 1000 }] }, ...over });

test('paidUntil: the end of the paid period, also when payments fail', () => {
  assert.equal(paidUntil(sub(), null), END);
  const live = { subscriptionId: 'sub_1', status: 'active', paidUntil: END };
  const next = { items: { data: [{ current_period_start: END / 1000, current_period_end: (END + 28 * DAY) / 1000 }] } };
  assert.equal(paidUntil(sub({ status: 'past_due', ...next }), live), END); // 更新の支払いに失敗
  const failed = { subscriptionId: 'sub_1', status: 'past_due', paidUntil: END };
  const later = { items: { data: [{ current_period_start: (END + 28 * DAY) / 1000, current_period_end: (END + 59 * DAY) / 1000 }] } };
  assert.equal(paidUntil(sub({ status: 'unpaid', ...later }), failed), END); // 期間が進んでも動かない
  assert.equal(paidUntil(sub({ status: 'canceled', ended_at: (END + 14 * DAY) / 1000, ...next }), failed), END);
  assert.equal(paidUntil(sub({ status: 'canceled', ended_at: (END + 14 * DAY) / 1000, cancellation_details: { reason: 'payment_failed' }, ...next }), live), END); // 失敗の知らせを逃した
  assert.equal(paidUntil(sub({ status: 'canceled', ended_at: END / 1000 }), live), END);
  assert.equal(paidUntil(sub({ status: 'canceled', ended_at: (START + DAY) / 1000 }), live), START + DAY); // すぐに終わらせた
  assert.equal(paidUntil(sub({ id: 'sub_2', status: 'incomplete' }), failed), END); // 払っていない新しい契約は数え直しにしない
  assert.equal(paidUntil(sub({ status: 'incomplete' }), null), null);
});

test('endingAt / phaseAt / deadline / pick', () => {
  assert.equal(endingAt(null), null);
  assert.equal(endingAt({ subscriptionId: 's', status: 'active', cancelAtPeriodEnd: false, periodEnd: END, paidUntil: END }), null);
  assert.equal(endingAt({ subscriptionId: 's', status: 'active', cancelAtPeriodEnd: true, periodEnd: END }), END);
  assert.equal(endingAt({ subscriptionId: 's', status: 'canceled', paidUntil: END }), END);
  assert.equal(deadlineFor(END), jst(2, 12)); // 2/11 いっぱい
  assert.equal(deadlineText(deadlineFor(END)), '2027年2月11日');
  assert.deepEqual([END - 1, END, jst(2, 7, 23), jst(2, 8, 3)].map((t) => phaseAt(END, t)), [1, 2, 2, 3]);
  const items = [3, 4, 5].map((bytes, id) => ({ id, bytes }));
  assert.deepEqual(pickForCleanup(items, 4).map((x) => x.id), [0, 1]);
  assert.deepEqual(pickForCleanup(items, 7).map((x) => x.id), [0, 1]);
  assert.deepEqual(pickForCleanup(items, 0), []);
});

const setup = async ({ limited = true } = {}) => {
  let now = START; const deleted = [];
  const stripe = { sub: null, down: false, calls: [] };
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status });
  const fetch = async (url, init) => {
    const path = new URL(url).pathname; stripe.calls.push(`${init.method} ${path}`);
    if (stripe.down) return json({ error: {} }, 500);
    if (path.startsWith('/v1/subscriptions/')) {
      if (init.method === 'DELETE') Object.assign(stripe.sub, { status: 'canceled', ended_at: now / 1000 });
      return json(stripe.sub);
    }
    return json({ error: {} }, 404);
  };
  const mailer = createStubMailer(); const send = mailer.send.bind(mailer); const refuse = new Set();
  mailer.send = async (m) => { if (refuse.has(m.to)) throw new Error('refused'); return send(m); };
  const t = await startApi({
    mailer, authOptions: { now: () => now },
    r2: { accountId: 'a', bucket: 'b', accessKeyId: 'k', secretAccessKey: 's', fetch: async (u, i) => { if (i.method === 'DELETE') deleted.push(new URL(u).pathname); return new Response(null, { status: 204 }); } },
    storageConfig: { freeBytes: limited ? 10 * GB : null, unlimitedOrgIds: [], stripe: { secretKey: 'k', webhookSecret: 'w', priceId: 'p', operatorEmail: 'S3@example.test', fetch } },
  });
  const admin = t.mkUser(); const member = t.mkUser(); const op = t.mkUser();
  const org = t.mkOrg(admin, member);
  let n = 0;
  const video = (date, gb, over = {}) => t.videos.create({ id: `v${++n}`, orgId: org.id, practiceDate: date, uploaderUserId: admin.user.id, originalName: `V${n}`, recordedAt: START + n, durationS: 1, sizeBytes: gb * GB, r2Key: `videos/v${n}.mp4`, status: 'ready', createdAt: START, ...over });
  const photo = (date, gb) => { const p = t.photos.create({ id: `p${++n}`, orgId: org.id, practiceDate: date, uploaderUserId: admin.user.id, originalName: `P${n}`, takenAt: START + n, width: 1, height: 1, sizeBytes: gb * GB, thumbBytes: 0, r2Key: `photos/p${n}.jpg`, thumbKey: `photos/p${n}_s.jpg`, createdAt: START }); t.photos.markReady(p.id); return p; };
  const setSub = (over) => { stripe.sub = sub({ customer: 'cus_1', cancel_at_period_end: false, metadata: { org_id: org.id, payer_user_id: admin.user.id }, ...over }); };
  t.orgBilling.setSubscription(org.id, { customerId: 'cus_1', subscriptionId: 'sub_1', status: 'active', payerUserId: admin.user.id, periodEnd: END, cancelAtPeriodEnd: false, paidUntil: END }, now);
  setSub({});
  const at = async (time, { sync = true } = {}) => { now = time; t.db.exec('UPDATE auth_tokens SET expires_at = NULL'); if (sync) await t.call('GET', `/api/orgs/${org.id}/billing?refresh=1`, admin.tok); await t.api.cleanup.tickAll(); };
  const mails = (kind) => mailer.sent.filter((m) => m.kind === kind);
  const list = async (me = op) => { const r = await t.call('GET', '/api/operator/cleanups', me.tok); return r.status === 200 ? (await r.json()).cleanups : r.status; };
  const decide = async (decision, over = {}) => { const c = (await list())[0]; return (await t.call('POST', `/api/operator/cleanups/${org.id}`, op.tok, { decision, endsAt: c.endsAt, deleteAt: c.deleteAt, ...over })).status; };
  const left = () => t.orgBilling.listStored(org.id).map((x) => x.id);
  return { t, stripe, mailer, refuse, admin, member, op, org, video, photo, setSub, at, mails, list, decide, left, deleted };
};
const run = (name, opts, fn) => test(name, { skip }, async () => { const c = await setup(opts); try { await fn(c); } finally { await c.t.close(); } });
const cancel = (c) => c.setSub({ cancel_at_period_end: true });
const ended = (c) => c.setSub({ status: 'canceled', cancel_at_period_end: true, ended_at: END / 1000 });

run('cancel → three notices → operator confirms → only the oldest are deleted after the deadline', {}, async (c) => {
  c.video('2026-11-03', 6); c.video('2026-10-01', 5); c.video('2026-12-20', 7); c.photo('2026-09-01', 1); // 19GB
  await c.at(START + DAY); assert.equal(c.mails('storage_cleanup').length, 0); // 続いている間は何もしない
  assert.deepEqual(await c.list(), []);
  cancel(c); await c.at(START + 2 * DAY); await c.at(START + 3 * DAY);
  assert.equal(c.mails('storage_cleanup').length, 1);
  assert.match(c.mails('storage_cleanup')[0].text, /2027年2月1日 に終わります[\s\S]*19\.0GB[\s\S]*2027年2月11日 を過ぎても 10\.0GB/);
  assert.equal(c.mails('storage_cleanup')[0].to, c.admin.user.email);
  assert.equal(await c.decide('delete'), 409); // 最後の知らせの前は選べない
  ended(c); await c.at(END + H);
  assert.match(c.mails('storage_cleanup')[1].text, /容量の追加が終わりました/);
  const s = await (await c.t.call('GET', `/api/orgs/${c.org.id}/storage`, c.member.tok)).json();
  assert.deepEqual(s.cleanup, { deleteAt: jst(2, 12), keepBytes: 10 * GB });
  assert.match(storageView(s, null).note, /2027年2月11日 を過ぎても/);
  assert.equal(c.mails('storage_cleanup_operator').length, 0);
  await c.at(jst(2, 8, 3)); await c.at(jst(2, 8, 4));
  assert.equal(c.mails('storage_cleanup').length, 3);
  assert.deepEqual(c.mails('storage_cleanup_operator').map((m) => m.to), ['S3@example.test']);
  const [item] = await c.list();
  assert.deepEqual(item.remove, { videos: 2, photos: 0, bytes: 11 * GB });
  assert.ok(cleanupView(item).canDelete);
  assert.equal(await c.list(c.admin), 404);
  assert.equal((await c.t.call('POST', `/api/operator/cleanups/${c.org.id}`, c.admin.tok, { decision: 'delete', endsAt: item.endsAt, deleteAt: item.deleteAt })).status, 404);
  assert.equal(await c.decide('delete', { deleteAt: 1 }), 409);
  assert.equal(await c.decide('delete'), 200);
  await c.at(jst(2, 11, 23)); assert.equal(c.left().length, 4); // 期限の日はまだ
  await c.at(jst(2, 12, 3));
  assert.deepEqual(c.left(), ['v3', 'p4']);
  assert.deepEqual(await c.list(), []);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(c.deleted.filter((p) => p.includes('videos/')).length, 2);
  assert.match(c.mails('storage_cleanup_done')[0].text, /動画 2 本・写真 0 枚\(11\.0GB\)/);
  const sent = c.mailer.sent.length; await c.at(jst(2, 13, 3)); assert.equal(c.mailer.sent.length, sent);
});

run('without the operator nothing is deleted, and the operator is reminded daily; "wait" stops the reminders', {}, async (c) => {
  c.video('2026-10-01', 12); ended(c);
  await c.at(jst(2, 8, 3)); await c.at(jst(2, 9, 3)); await c.at(jst(2, 20, 3));
  assert.equal(c.left().length, 1); assert.equal(c.mails('storage_cleanup_operator').length, 3);
  assert.equal(await c.decide('wait'), 200);
  await c.at(jst(2, 25, 3));
  assert.equal(c.left().length, 1); assert.equal(c.mails('storage_cleanup_operator').length, 3);
  assert.equal(await c.decide('delete'), 200);
  await c.at(jst(2, 26, 3)); assert.equal(c.left().length, 0);
});

run('paying again before the deadline keeps everything', {}, async (c) => {
  c.video('2026-10-01', 12); ended(c);
  await c.at(jst(2, 8, 3)); assert.equal(await c.decide('delete'), 200);
  c.setSub({}); // Stripe では支払い済みだが、知らせがまだ届いていない
  await c.at(jst(2, 12, 3), { sync: false });
  assert.equal(c.left().length, 1); assert.deepEqual(await c.list(), []);
});

run('Stripe down: nothing is deleted and the run reports a failure', {}, async (c) => {
  c.video('2026-10-01', 12); ended(c);
  await c.at(jst(2, 8, 3)); await c.decide('delete');
  c.stripe.down = true;
  await c.at(jst(2, 12, 3)); assert.equal(c.left().length, 1);
  assert.deepEqual(await c.t.api.cleanup.tickAll(), { failed: 1 });
  c.stripe.down = false; await c.at(jst(2, 12, 4)); assert.equal(c.left().length, 0);
});

run('failed payment: counted from the end of the paid period; the contract is ended before deleting', {}, async (c) => {
  c.video('2026-10-01', 12);
  c.setSub({ status: 'past_due', items: { data: [{ current_period_start: END / 1000, current_period_end: (END + 28 * DAY) / 1000 }] } });
  await c.at(END + 2 * H);
  assert.match(c.mails('storage_cleanup')[0].text, /支払いを確認できませんでした。支払い済みの期間は、2027年2月1日 まで/);
  await c.at(jst(2, 8, 3)); await c.decide('delete'); await c.at(jst(2, 12, 3));
  assert.equal(c.stripe.sub.status, 'canceled');
  assert.equal(c.left().length, 0);
});

run('if no admin can be reached nothing is deleted; a late last notice moves the deadline', {}, async (c) => {
  c.video('2026-10-01', 12); ended(c); c.refuse.add(c.admin.user.email);
  await c.at(jst(2, 8, 3)); await c.at(jst(2, 12, 3));
  assert.match(c.mails('storage_cleanup_operator')[0].text, /最後の知らせを送れていません/);
  assert.equal(await c.decide('delete'), 409); assert.equal(c.left().length, 1);
  c.refuse.clear(); await c.at(jst(2, 13, 3));
  assert.equal((await c.list())[0].deleteAt, jst(2, 16));
  assert.match(c.mails('storage_cleanup').at(-1).text, /2027年2月15日 を過ぎても/);
  await c.decide('delete'); await c.at(jst(2, 15, 12)); assert.equal(c.left().length, 1);
  await c.at(jst(2, 16, 3)); assert.equal(c.left().length, 0);
});

run('an org that never paid is not touched', {}, async (c) => {
  const other = c.t.mkOrg(c.member); c.video('2026-10-01', 50, { orgId: other.id });
  await c.at(jst(2, 8, 3)); await c.at(jst(3, 1, 3));
  assert.equal(c.mailer.sent.length, 0); assert.equal(c.t.orgBilling.listStored(other.id).length, 1);
});

run('deleting enough in time cancels the plan; photos go only after all videos', {}, async (c) => {
  const v = c.video('2026-12-01', 4); c.photo('2026-10-01', 6); c.photo('2026-11-01', 6); ended(c);
  await c.at(jst(2, 8, 3));
  assert.deepEqual((await c.list())[0].remove, { videos: 1, photos: 1, bytes: 10 * GB });
  await c.decide('delete');
  c.t.photos.deleteWithPurge('p2', END); await c.at(jst(2, 12, 3)); // 10GB ちょうど
  assert.deepEqual(c.left(), [v.id, 'p3']);
  assert.equal(c.t.orgBilling.getCleanup(c.org.id), null);
});

test('an unlimited org has no amount to keep, so it is never a target', () => {
  const s = createOrgStorageService({ repo: { limitOverride: () => null }, accounts: {}, mailer: {}, baseUrl: '', freeBytes: 10 * GB, unlimitedOrgIds: ['own'] });
  assert.equal(s.baseLimit('own'), null);
  assert.equal(s.baseLimit('other'), 10 * GB);
});

run('nothing happens while the limit is off', { limited: false }, async (c) => {
  c.video('2026-10-01', 50); ended(c);
  await c.at(jst(2, 8, 3)); await c.at(jst(3, 1, 3));
  assert.equal(c.mailer.sent.length, 0); assert.deepEqual(await c.list(), []); assert.equal(c.left().length, 1);
});

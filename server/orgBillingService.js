// server/orgBillingService.js
// 組織の容量を増やす支払い(Stripe Checkout の定期課金)。
// Stripe を正とし、知らせ(Webhook)の中身は使わず、毎回いまの契約を取り直して保存する(順番の入れ替わり・再送に強い)。
// 1 台構成なので、Stripe とのやり取りはこのプロセスの中で 1 つずつ行う(二重の申し込みを防ぐ)。
import { isOpenStatus } from './domain/orgStorage.js';
import { paidUntil } from './domain/orgCleanup.js';

const fail = (status, code, message) => Object.assign(new Error(message), { http: { status, code, message } });

export function createOrgBillingService({ repo, accounts, stripe, priceId, baseUrl, onSynced = () => {}, now = Date.now, log = console.error }) {
  let tail = Promise.resolve();
  const serial = (fn) => { const p = tail.then(fn); tail = p.catch(() => {}); return p; };
  const base = String(baseUrl).replace(/\/+$/, '');
  const pageUrl = (q = '') => `${base}/account${q}#org`;

  // いまの契約を取り直して保存する。metadata に組織が無い契約(ほかの用途)は無視する。
  async function sync(subscriptionId) {
    const s = await stripe.getSubscription(subscriptionId);
    const orgId = s.metadata?.org_id;
    if (!orgId || !accounts.getOrg(orgId)) return;
    const cur = repo.getBilling(orgId);
    if (cur?.subscriptionId && cur.subscriptionId !== s.id && isOpenStatus(cur.status)) {
      if (!isOpenStatus(s.status)) return; // 終わった古い契約の知らせ
      log(`[billing] two open subscriptions for one org: keep ${cur.subscriptionId}, check ${s.id} in Stripe`);
      return;
    }
    const end = s.items?.data?.[0]?.current_period_end ?? s.current_period_end ?? null;
    repo.setSubscription(orgId, {
      customerId: typeof s.customer === 'string' ? s.customer : s.customer?.id ?? null, subscriptionId: s.id, status: s.status,
      payerUserId: s.metadata.payer_user_id ?? null, periodEnd: end == null ? null : end * 1000,
      cancelAtPeriodEnd: s.cancel_at_period_end === true || s.cancel_at != null,
      paidUntil: paidUntil(s, cur),
    }, now());
    onSynced(orgId);
  }

  // 前の申し込みの画面の始末。支払い済みなら契約を取り込む。まだ開いていれば閉じて、二重に払えないようにする。
  async function settleCheckout(orgId, { close }) {
    const sid = repo.getBilling(orgId)?.checkoutSessionId;
    if (!sid) return;
    let c;
    try { c = await stripe.getCheckout(sid); } catch (e) {
      if (e?.status !== 404) throw e;
      repo.setCheckoutSession(orgId, null, now()); // Stripe に無い(テスト用と本番用の鍵を切り替えたなど)
      return;
    }
    if (c.status === 'open') {
      if (!close) return;
      try { await stripe.expireCheckout(sid); } catch (e) {
        c = await stripe.getCheckout(sid); // 閉じる直前に支払いが済んだ
        if (c.status === 'open') throw e;
      }
    }
    if (c.status === 'complete' && c.subscription) await sync(typeof c.subscription === 'string' ? c.subscription : c.subscription.id);
    repo.setCheckoutSession(orgId, null, now());
  }

  // 支払った人が退会した契約は、次の更新で止める(退会した人のカードに請求し続けない)。
  // 支払いが済んでいない契約(再請求の途中など)は、あとで引き落とされないよう、すぐに終わらせる。
  async function cancelOrphans() {
    for (const b of repo.listOrphans()) {
      try { await (b.status === 'active' || b.status === 'trialing' ? stripe.cancelAtPeriodEnd(b.subscriptionId) : stripe.cancelNow(b.subscriptionId)); await sync(b.subscriptionId); } catch (e) {
        log(`[billing] cancel after account deletion failed (will retry): ${e?.message ?? 'Error'}`);
      }
    }
  }

  return {
    // 支払いの画面から戻ったとき: 知らせが遅れていても、結果を取り込む。
    refresh: (orgId) => serial(() => settleCheckout(orgId, { close: false })),

    checkout: (orgId, user) => serial(async () => {
      await settleCheckout(orgId, { close: true });
      if (isOpenStatus(repo.getBilling(orgId)?.status)) throw fail(409, 'already_subscribed', 'この組織は、すでに申し込み済みです');
      const meta = { org_id: orgId, payer_user_id: user.id };
      const c = await stripe.createCheckout({
        mode: 'subscription', locale: 'ja', line_items: [{ price: priceId, quantity: 1 }], customer_email: user.email,
        metadata: meta, subscription_data: { metadata: meta }, success_url: pageUrl('?billing=done'), cancel_url: pageUrl(),
      });
      repo.setCheckoutSession(orgId, c.id, now());
      return c.url;
    }),

    // 支払いの管理(カードの変更・解約・領収書)。請求先の情報が出るので、支払っている本人だけ。
    portal: async (orgId, user) => {
      const b = repo.getBilling(orgId);
      if (!b?.customerId) throw fail(404, 'not_found', '支払いの情報がありません');
      if (b.payerUserId !== user.id) throw fail(403, 'forbidden', '支払いを管理できるのは、申し込んだ人だけです');
      return (await stripe.createPortal({ customer: b.customerId, return_url: pageUrl('?billing=done'), locale: 'ja' })).url;
    },

    onEvent: (event) => serial(async () => {
      const o = event?.data?.object;
      if (event?.type === 'checkout.session.completed' && o?.mode === 'subscription' && o.subscription) await sync(o.subscription);
      else if (/^customer\.subscription\./.test(event?.type ?? '') && o?.id) await sync(o.id);
      else return;
      await cancelOrphans();
    }),

    // 契約の取り直し(支払いの管理から戻ったとき)。
    resync: (orgId) => serial(async () => { const id = repo.getBilling(orgId)?.subscriptionId; if (id) await sync(id); }),
    cancelOrphans: () => serial(cancelOrphans),

    // 契約が終わったことを Stripe で確かめてから fn(同期)を呼ぶ。開いたままの申し込みの画面は閉じ、支払いの済んでいない契約は
    // 終わらせる(消したあとに引き落とされないように)。契約が続いていれば呼ばずに null。確かめられなければ例外。
    whenEnded: (orgId, fn) => serial(async () => {
      await settleCheckout(orgId, { close: true });
      const id = repo.getBilling(orgId)?.subscriptionId;
      if (!id) return null;
      await sync(id);
      const status = repo.getBilling(orgId).status;
      if (status === 'active' || status === 'trialing') return null;
      if (isOpenStatus(status)) { await stripe.cancelNow(id); await sync(id); }
      return isOpenStatus(repo.getBilling(orgId).status) ? null : fn();
    }),
  };
}

// server/routes/orgBilling.js
// 組織の保存容量と、容量を増やす支払い。
//   GET  /api/orgs/:orgId/storage → { usedBytes, limitBytes(null=上限なし), state:'ok'|'near'|'full' }(部員)
//   GET  /api/orgs/:orgId/billing[?refresh=1] → { available, plan:{limitBytes,priceYen}, subscription:null|{ status, open, cancelAtPeriodEnd, periodEnd, mine } }(管理者)
//   POST /api/orgs/:orgId/billing/checkout → { url }(管理者。Stripe の支払いの画面)
//   POST /api/orgs/:orgId/billing/portal   → { url }(申し込んだ本人。カードの変更・解約。管理者でなくなっても、組織を抜けても使える)
//   GET  /api/billing/mine → { subscriptions:[{ orgId, orgName, status, cancelAtPeriodEnd, periodEnd }] }(自分が支払っている、まだ終わっていない契約。脱退したあとも見られる)
//   POST /api/stripe/webhook               → Stripe からの知らせ(署名を確かめる)
// アプリ(iPhone)が使うのは storage だけ。値段と申し込みの案内は Web だけに出す(App Store の規約 3.1.3)。
// 支払いの設定(STRIPE_*)が無ければ available: false、checkout・portal は 503 billing_unavailable。
import { send } from './http.js';
import { err } from './jsonApi.js';
import { isMemberOfOrg } from '../domain/policy.js';
import { PAID_PLAN, isOpenStatus } from '../domain/orgStorage.js';
import { verifyWebhook } from '../stripeClient.js';

const PATH_RE = /^\/api\/orgs\/([^/]+)\/(storage|billing|billing\/checkout|billing\/portal)$/;
const MAX_EVENT_BYTES = 512 * 1024;

async function readRaw(req) {
  const chunks = []; let size = 0;
  for await (const c of req.iterator({ destroyOnReturn: false })) {
    size += c.length;
    if (size > MAX_EVENT_BYTES) throw Object.assign(new Error('too large'), { code: 'too_large' });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

export function createOrgBillingRoute({ storage, billing = null, repo, accounts, webhookSecret = null, log = console.error }) {
  async function webhook(req, res, ctx) {
    if (!billing || !webhookSecret) { err(res, 503, 'billing_unavailable', '支払いの設定がありません'); return; }
    const raw = await readRaw(req);
    if (!verifyWebhook({ payload: raw, header: req.headers['stripe-signature'], secret: webhookSecret, nowMs: ctx.now() })) {
      err(res, 400, 'invalid_signature', '署名が正しくありません'); return;
    }
    let event;
    try { event = JSON.parse(raw.toString('utf8')); } catch { err(res, 400, 'invalid_input', 'JSON を読めません'); return; }
    // 失敗は 500 で返し、Stripe に送り直してもらう。
    try { await billing.onEvent(event); } catch (e) {
      log(`[billing] event failed: ${e?.message ?? 'Error'}`);
      err(res, 500, 'internal_error', '処理できませんでした'); return;
    }
    send(res, 200, { received: true });
  }

  return async function orgBillingRoute(req, res, ctx) {
    if (ctx.path === '/api/stripe/webhook' && ctx.method === 'POST') { await webhook(req, res, ctx); return true; }
    if (ctx.path === '/api/billing/mine' && ctx.method === 'GET') {
      const me = ctx.getSubject();
      if (me?.kind !== 'user') { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
      const rows = billing ? repo.listByPayer(me.userId).filter((b) => isOpenStatus(b.status)) : [];
      send(res, 200, { subscriptions: rows.map((b) => ({ orgId: b.orgId, orgName: accounts.getOrg(b.orgId)?.name ?? '', status: b.status, cancelAtPeriodEnd: b.cancelAtPeriodEnd, periodEnd: b.periodEnd })) });
      return true;
    }
    const m = PATH_RE.exec(ctx.path);
    if (!m || !storage) return false;
    const action = m[2];
    if (ctx.method !== (action.includes('/') ? 'POST' : 'GET')) return false;
    let orgId;
    try { orgId = decodeURIComponent(m[1]); } catch { err(res, 404, 'not_found', '組織が見つかりません'); return true; }
    const subject = ctx.getSubject();
    if (subject?.kind !== 'user') { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
    const payerPortal = action === 'billing/portal' && !!billing && repo.getBilling(orgId)?.payerUserId === subject.userId;
    if (!payerPortal && !isMemberOfOrg(subject, orgId)) { err(res, 404, 'not_found', '組織が見つかりません'); return true; }
    if (action === 'storage') { send(res, 200, storage.get(orgId)); return true; }

    if (!payerPortal && !accounts.isOrgAdmin(orgId, subject.userId)) { err(res, 403, 'forbidden', '組織管理者のみ操作できます'); return true; }
    const user = accounts.getUser(subject.userId);
    const available = !!billing && storage.isLimited(orgId);
    if (action === 'billing') {
      if (billing && new URL(req.url, 'http://localhost').searchParams.get('refresh') === '1') {
        try { await billing.refresh(orgId); await billing.resync(orgId); } catch (e) { log(`[billing] refresh failed: ${e?.message ?? 'Error'}`); }
      }
      const b = repo.getBilling(orgId);
      send(res, 200, {
        available, plan: PAID_PLAN,
        subscription: b?.subscriptionId ? {
          status: b.status, open: isOpenStatus(b.status), cancelAtPeriodEnd: b.cancelAtPeriodEnd, periodEnd: b.periodEnd, mine: b.payerUserId === user.id,
        } : null,
      });
      return true;
    }
    if (!billing || (action === 'billing/checkout' && !available)) { err(res, 503, 'billing_unavailable', 'いまは申し込みを受け付けていません'); return true; }
    if (action === 'billing/checkout' && user.email_verified_at == null) { err(res, 403, 'email_not_verified', 'メールアドレスを確認してから申し込んでください'); return true; }
    try {
      send(res, 200, { url: await (action === 'billing/checkout' ? billing.checkout(orgId, user) : billing.portal(orgId, user)) });
    } catch (e) {
      if (e?.http) { err(res, e.http.status, e.http.code, e.http.message); return true; }
      if (e?.code !== 'stripe_error') throw e;
      log(`[billing] ${action} failed: ${e.message}`);
      err(res, 502, 'bad_gateway', '支払いのサービスに接続できませんでした。時間をおいてやり直してください');
    }
    return true;
  };
}

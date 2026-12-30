// server/stripeClient.js
// Stripe の最小クライアント(依存なし。fetch は差し替え可能)と、Webhook の署名の検証。
// 例外・ログに、キー・応答の本文・利用者の情報を入れない(ステータスとエラーコードだけ)。
import { createHmac, timingSafeEqual } from 'node:crypto';

// { a: { b: 1 }, c: [{ d: 2 }] } → a[b]=1&c[0][d]=2(Stripe のフォーム形式)
export function encodeForm(obj) {
  const out = new URLSearchParams();
  const walk = (prefix, v) => {
    if (v == null) return;
    if (typeof v === 'object') { for (const [k, x] of Object.entries(v)) walk(prefix ? `${prefix}[${k}]` : k, x); return; }
    out.append(prefix, String(v));
  };
  walk('', obj);
  return out.toString();
}

export function createStripeClient({ secretKey, fetch: doFetch = globalThis.fetch, timeoutMs = 10_000 }) {
  async function call(method, path, body, idempotencyKey) {
    let res;
    try {
      res = await doFetch(`https://api.stripe.com/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${secretKey}`,
          ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        ...(body ? { body: encodeForm(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) { throw Object.assign(new Error(`Stripe に接続できません(${e?.name ?? 'Error'})`), { code: 'stripe_error' }); }
    let json = null;
    try { json = await res.json(); } catch { /* 本文なし */ }
    if (!res.ok || !json) throw Object.assign(new Error(`Stripe ${method} ${path.split('/')[1]}: ${res.status} ${json?.error?.code ?? ''}`), { code: 'stripe_error', status: res.status });
    return json;
  }
  const id = encodeURIComponent;
  return {
    createCheckout: (body) => call('POST', '/checkout/sessions', body),
    getCheckout: (sid) => call('GET', `/checkout/sessions/${id(sid)}`),
    expireCheckout: (sid) => call('POST', `/checkout/sessions/${id(sid)}/expire`),
    getSubscription: (sid) => call('GET', `/subscriptions/${id(sid)}`),
    cancelAtPeriodEnd: (sid) => call('POST', `/subscriptions/${id(sid)}`, { cancel_at_period_end: true }),
    // すぐに終わらせる(未払いの請求の自動の取り立ても止まる)。
    cancelNow: (sid) => call('DELETE', `/subscriptions/${id(sid)}`),
    createPortal: (body) => call('POST', '/billing_portal/sessions', body),
  };
}

// Stripe-Signature: t=<秒>,v1=<hex>[,v1=…]。署名は `${t}.${生の本文}` の HMAC-SHA256。
export function verifyWebhook({ payload, header, secret, nowMs, toleranceS = 300 }) {
  const parts = String(header ?? '').split(',').map((p) => p.trim().split('='));
  const t = parts.find(([k]) => k === 't')?.[1];
  if (!secret || !t || !/^\d+$/.test(t) || Math.abs(nowMs / 1000 - Number(t)) > toleranceS) return false;
  const want = createHmac('sha256', secret).update(`${t}.`).update(payload).digest();
  return parts.some(([k, v]) => {
    if (k !== 'v1' || !/^[0-9a-f]{64}$/.test(v ?? '')) return false;
    return timingSafeEqual(want, Buffer.from(v, 'hex'));
  });
}

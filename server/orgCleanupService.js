// server/orgCleanupService.js
// 容量の追加の契約が終わって 10 日たった組織で、無料の上限を超えた動画・写真を古いものから消す。
// 消すのは、(1) 管理者への最後の知らせが届けられ、(2) 運営者が「予定どおり消す」を選び、(3) 知らせた期限を過ぎ、
// (4) 直前に Stripe で契約が終わっていることを確かめられたときだけ。1 つでも欠けたら消さない。
// 契約したことがない組織と、上限なしの組織(部)は対象にならない。
import { isOpenStatus } from './domain/orgStorage.js';
import { DAY_MS, deadlineAfterLastNotice, deadlineFor, deadlineText, endingAt, phaseAt, pickForCleanup } from './domain/orgCleanup.js';

const gb = (n) => `${(n / 1e9).toFixed(1)}GB`;
const OPERATOR_REMIND_MS = 20 * 3600_000; // 夜間の実行ごとに 1 通

export function createOrgCleanupService({ repo, billing, storage, accounts, videos, photos, mailer, baseUrl, operatorEmail, onDeleted = () => {}, now = Date.now, log = console.error }) {
  const base = String(baseUrl).replace(/\/+$/, '');
  let tail = Promise.resolve();
  const serial = (fn) => { const p = tail.then(fn); tail = p.catch(() => {}); return p; };

  // いまの予定。対象でなければ null。
  function assess(orgId) {
    const keepBytes = storage.baseLimit(orgId);
    const b = repo.getBilling(orgId);
    const endsAt = keepBytes == null ? null : endingAt(b);
    if (endsAt == null) return null;
    const excess = repo.storedBytes(orgId) - keepBytes;
    return excess > 0 ? { orgId, subscriptionId: b.subscriptionId, payerUserId: b.payerUserId, endsAt, unpaid: isOpenStatus(b.status) && b.status !== 'active' && b.status !== 'trialing', keepBytes, excess } : null;
  }
  // 同じ契約の、同じ終わりについての予定か(Stripe の時刻の小さなずれは同じとみなす)。
  const sameEnd = (row, a) => row.subscriptionId === a.subscriptionId && Math.abs(row.endsAt - a.endsAt) < DAY_MS;
  const picks = (a) => pickForCleanup(repo.listStored(a.orgId), a.excess);
  const totals = (list) => ({ videos: list.filter((x) => x.kind === 'video').length, photos: list.filter((x) => x.kind === 'photo').length, bytes: list.reduce((n, x) => n + x.bytes, 0) });
  const countText = (t) => `動画 ${t.videos} 本・写真 ${t.photos} 枚(${gb(t.bytes)})`;

  async function send(to, kind, lines) {
    try { await mailer.send({ to, kind, text: lines.join('\n') }); return true; } catch (e) {
      log(`[cleanup] mail failed: ${e?.message ?? 'Error'}`);
      return false;
    }
  }
  // 組織の管理者と、支払った人へ送る。1 人にでも送れたら true。
  async function sendAdmins(orgId, payerUserId, lines) {
    let ok = false;
    for (const uid of new Set([...accounts.listOrgAdmins(orgId), payerUserId])) {
      const u = uid == null ? null : accounts.getUser(uid);
      if (!u || u.deleted_at != null || u.email_verified_at == null) continue;
      if (await send(u.email, 'storage_cleanup', lines)) ok = true;
    }
    return ok;
  }

  function noticeLines(a, phase, deleteAt) {
    const name = accounts.getOrg(a.orgId)?.name ?? '';
    const day = deadlineText(deleteAt);
    return [
      phase < 3 && a.unpaid ? `「${name}」の容量の追加の支払いを確認できませんでした。支払い済みの期間は、${deadlineText(a.endsAt + 1)} までです。`
        : phase === 1 ? `「${name}」の容量の追加は、${deadlineText(a.endsAt + 1)} に終わります。`
        : phase === 2 ? `「${name}」の容量の追加が終わりました。` : `「${name}」の動画と写真を、まもなく消します。`,
      `今の量は ${gb(a.keepBytes + a.excess)} で、${gb(a.keepBytes)} を超えています。`,
      '',
      `${day} を過ぎても ${gb(a.keepBytes)} を超えていると、収まるまで、古い動画から(足りなければ写真も)消します。動画に付いたコメントも消えます。消したものは元に戻せません。`,
      '軌跡・反省・目標は消えません。',
      '',
      `必要なものは、${day} までにアプリから保存してください。要らないものを先に消して ${gb(a.keepBytes)} 以下にすると、残りは消えません。`,
      '',
      '支払いの状態は、次のページで確かめられます。支払いが済むと、消す予定はなくなります。',
      `${base}/account#org`,
    ];
  }

  async function mailOperator(a, row) {
    const name = accounts.getOrg(a.orgId)?.name ?? '';
    return send(operatorEmail, 'storage_cleanup_operator', [
      `「${name}」の容量の追加が終わり、${countText(totals(picks(a)))}を消す期限が近づいています。`,
      ...(row.phase === 3 ? [`期限: ${deadlineText(row.deleteAt)}`, '管理者への最後の知らせは送れました。']
        : ['管理者へ最後の知らせを送れていません。送れるまで、消すことはありません。']),
      '',
      '次のページにログインして、「予定どおり消す」か「待つ」を選んでください。選ぶまで消しません。',
      `${base}/account#cleanup`,
    ]);
  }

  // 期限が来て、運営者が確認した組織の分を消す。消したら合計、消せなければ null。
  const remove = (orgId) => billing.whenEnded(orgId, () => {
    // ここは同期。支払いの処理と交互にならない。取り直した契約で、もう一度全部確かめる。
    const a = assess(orgId);
    const row = repo.getCleanup(orgId);
    if (!a || !row || !sameEnd(row, a) || row.doneAt != null || row.phase !== 3 || row.decision !== 'delete' || now() < row.deleteAt) return null;
    const list = picks(a);
    for (const x of list) (x.kind === 'video' ? videos : photos).deleteWithPurge(x.id, now());
    repo.setCleanup({ ...row, doneAt: now() });
    return { a, total: totals(list) };
  });

  async function tickOne(orgId) {
    const a = assess(orgId);
    let row = repo.getCleanup(orgId);
    if (!a) { if (row && row.doneAt == null) repo.deleteCleanup(orgId); return; } // 続けることになった・収まった
    if (!row || !sameEnd(row, a)) {
      row = { orgId, subscriptionId: a.subscriptionId, endsAt: a.endsAt, deleteAt: deadlineFor(a.endsAt), phase: 0, operatorMailedAt: null, decision: null, doneAt: null };
      repo.setCleanup(row);
    }
    if (row.doneAt != null) return;
    // 送っている間に運営者が判断を保存することがあるので、書くときは最新の行に重ねる。
    const save = (patch) => { const cur = repo.getCleanup(orgId); if (!cur || !sameEnd(cur, a)) return false; row = { ...cur, ...patch }; repo.setCleanup(row); return true; };

    const phase = phaseAt(row.endsAt, now());
    if (phase > row.phase) {
      const deleteAt = phase === 3 ? deadlineAfterLastNotice(row.deleteAt, now()) : row.deleteAt;
      if (await sendAdmins(orgId, a.payerUserId, noticeLines(a, phase, deleteAt)) && !save({ phase, deleteAt })) return;
    }
    if (phase === 3 && row.decision == null && (row.operatorMailedAt == null || now() - row.operatorMailedAt >= OPERATOR_REMIND_MS)) {
      if (await mailOperator(a, row) && !save({ operatorMailedAt: now() })) return;
    }
    if (row.phase !== 3 || row.decision !== 'delete' || now() < row.deleteAt) return;
    const done = await remove(orgId);
    if (!done) return;
    onDeleted();
    const name = accounts.getOrg(orgId)?.name ?? '';
    const lines = [`「${name}」の容量の追加が終わって期限を過ぎたため、${countText(done.total)}を消しました。`, `残りは ${gb(done.a.keepBytes)} 以下です。軌跡・反省・目標は消していません。`];
    await sendAdmins(orgId, done.a.payerUserId, lines);
    await send(operatorEmail, 'storage_cleanup_done', lines);
  }

  const failed = (orgId) => (e) => { log(`[cleanup] ${orgId} failed: ${e?.message ?? 'Error'}`); return false; };
  const tick = (orgId) => serial(() => tickOne(orgId)).then(() => true, failed(orgId));

  return {
    tick,
    // 全部の組織を見る(夜間と 1 時間ごと)。失敗した数を返す。
    async tickAll() {
      let bad = 0;
      for (const orgId of repo.listBilledOrgs()) if (!await tick(orgId)) bad += 1;
      return { failed: bad };
    },
    // 組織の画面に出す予定。無ければ null。
    pending(orgId) {
      const a = assess(orgId); const row = a && repo.getCleanup(orgId);
      if (!a || (row && sameEnd(row, a) && row.doneAt != null)) return null;
      return { deleteAt: row && sameEnd(row, a) ? row.deleteAt : deadlineFor(a.endsAt), keepBytes: a.keepBytes };
    },
    isOperator: (user) => !!user && user.deleted_at == null && user.email_verified_at != null && user.email.toLowerCase() === operatorEmail.toLowerCase(),
    // 運営者の一覧。期限の近い順。
    list() {
      return repo.listCleanups().flatMap((row) => {
        const a = row.doneAt == null ? assess(row.orgId) : null;
        if (!a || !sameEnd(row, a)) return [];
        return [{ orgId: row.orgId, orgName: accounts.getOrg(row.orgId)?.name ?? '', endsAt: row.endsAt, deleteAt: row.deleteAt, usedBytes: a.keepBytes + a.excess, keepBytes: a.keepBytes, remove: totals(picks(a)), noticed: row.phase === 3, decision: row.decision }];
      });
    },
    // 運営者の判断。見ていた予定(endsAt・deleteAt)と違えば false。消すのは、最後の知らせのあとだけ選べる。
    decide(orgId, { decision, endsAt, deleteAt }) {
      const a = assess(orgId); const row = repo.getCleanup(orgId);
      if (!a || !row || !sameEnd(row, a) || row.doneAt != null || row.endsAt !== endsAt || row.deleteAt !== deleteAt) return false;
      if (decision === 'delete' && row.phase !== 3) return false;
      repo.setCleanup({ ...row, decision });
      return true;
    },
  };
}

// server/orgStorageService.js
// 組織の使用量・上限の判定と、上限が近い・いっぱいのときの管理者へのメール。
// 上限の機能は STORAGE_FREE_GB を設定したときだけ動く(未設定なら上限なし。使用量は答える)。
import { limitFor, storageState } from './domain/orgStorage.js';

const gb = (n) => `${(n / 1e9).toFixed(1)}GB`;

export function createOrgStorageService({ repo, accounts, mailer, baseUrl, freeBytes = null, unlimitedOrgIds = [], canBuy = false, cleanupPending = () => null, now = Date.now, log = console.error }) {
  const unlimited = new Set(unlimitedOrgIds);

  function get(orgId) {
    const usedBytes = repo.usedBytes(orgId, now());
    const limitBytes = limitFor({
      freeBytes, unlimited: unlimited.has(orgId), override: repo.limitOverride(orgId), status: repo.getBilling(orgId)?.status ?? null,
    });
    const cleanup = cleanupPending(orgId); // 契約が終わり、上限を超えた分を消す予定
    return { usedBytes, limitBytes, state: storageState(usedBytes, limitBytes), ...(cleanup ? { cleanup } : {}) };
  }

  // 契約が無いときの上限(上限なしは null)。
  const baseLimit = (orgId) => limitFor({ freeBytes, unlimited: unlimited.has(orgId), override: repo.limitOverride(orgId) });

  // addBytes を足しても上限に収まるか。
  function fits(orgId, addBytes) {
    const s = get(orgId);
    return s.limitBytes == null || s.usedBytes + addBytes <= s.limitBytes;
  }

  // 送りかけの動画・写真をやり直して sizeBytes にしても収まるか。増えない分は、上限を超えていても受け付ける。
  const fitsInstead = (orgId, counted, sizeBytes) => sizeBytes <= counted || fits(orgId, sizeBytes - counted);
  const fitsRestart = (orgId, videoId, sizeBytes) => fitsInstead(orgId, repo.countedBytes(videoId, now()), sizeBytes);
  const fitsPhoto = (orgId, photoId, bytes) => fitsInstead(orgId, repo.countedPhotoBytes(photoId, now()), bytes);

  // 管理者へのメール。80%・いっぱいで 1 回ずつ。80% を下回ったら、また送れるようにする。
  // refused は、上限に収まらず断ったとき(80% 以上なら、いっぱいとして知らせる。空きがあるのに大きすぎた 1 本では送らない)。
  async function notify(orgId, { refused = false } = {}) {
    const s = get(orgId);
    if (s.limitBytes == null) return;
    const level = s.state === 'full' || (refused && s.state === 'near') ? 100 : s.state === 'near' ? 80 : 0;
    const before = repo.notifiedLevel(orgId);
    if (level === 0) { if (before !== 0) repo.setNotifiedLevel(orgId, 0); return; }
    if (level <= before) return;
    repo.setNotifiedLevel(orgId, level); // 先に印を付ける(同時の完了で二重に送らない)
    const org = accounts.getOrg(orgId);
    const lines = [
      level === 100 ? `「${org.name}」の保存容量がいっぱいになりました。` : `「${org.name}」の保存容量が、残り少なくなっています。`,
      `使用量: ${gb(s.usedBytes)} / ${gb(s.limitBytes)}`,
      '',
      level === 100 ? `新しい動画と写真は、容量が空くまでアップロードできません。${s.cleanup ? '' : '今あるものは消えず、これまでどおり見られます。'}` : `上限に達すると、新しい動画と写真をアップロードできなくなります。${s.cleanup ? '' : '今あるものは消えません。'}`,
      '要らない動画や写真を消すと、その分の容量が空きます。',
      ...(canBuy ? ['', '容量を増やすには、次のページの「保存容量」から申し込めます。', `${String(baseUrl).replace(/\/+$/, '')}/account#org`] : []),
    ];
    for (const uid of accounts.listOrgAdmins(orgId)) {
      const u = accounts.getUser(uid);
      if (!u || u.deleted_at != null || u.email_verified_at == null) continue;
      try { await mailer.send({ to: u.email, kind: level === 100 ? 'storage_full' : 'storage_near', text: lines.join('\n') }); } catch (e) {
        log(`[storage] mail failed: ${e?.message ?? 'Error'}`);
      }
    }
  }

  return { get, baseLimit, fits, fitsRestart, fitsPhoto, notify: (orgId, o) => notify(orgId, o).catch((e) => log(`[storage] notify failed: ${e?.name ?? 'Error'}`)), isLimited: (orgId) => freeBytes != null && !unlimited.has(orgId) };
}

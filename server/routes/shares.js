// server/routes/shares.js
// アプリ向け API のうち練習日の共有リンク(016。practice_shares・practice_share_grants)。
// リンクを作る側(/api/shares)と、リンクを開いた人が読む側(/api/shared-practice)。
//   POST   /api/shares { practiceDayId, permission: view|comment } → 201 { id, token, permission, scope, url }
//          同じ人・日・権限・scope の、停止していないリンクがあれば新しく作らずそれを 200 で。url は `${baseUrl}/s/${token}`。
//          作れるのは練習日の組織の部員(管理者は scope team、ほかは own)か、個人の練習日の持ち主(own)。読めない練習日は 404、読めるが部員でない人は 403。
//   GET    /api/shares?practiceDayId=   [{ id, token, permission, scope, url }]  自分が作った、停止していない・今も効くリンク
//   DELETE /api/shares/:id              → 204 停止(作った人か、練習日の組織の管理者。ほかは 404。停止済みでも 204)
//   POST   /api/shares/open { token }   → 200 { shareId, practiceDayId, permission } 許可(grant)ができる。無効・停止済み・作った人が効かせられない token は 404
//   GET    /api/shared-practice         [{ shareId, practiceDayId, date, name, sharedByName, permission }]  自分が開いた練習(date の新しい順、同じ日は開いた新しい順)
//   GET    /api/shared-practice/:shareId → { practiceDay: { id, date, name }, permission, sharedByName,
//          sessions: [{ id, role, boatNo, startedMs, endedMs }], videos: [{ id, durationS, recordedAt, offsetMs, targetSessionId, alsoInShot }],
//          comments: [{ id, targetType, targetId, positionMs, tag, text, createdAt, updatedAt, authorName, isMine }] }
//   GET    /api/shared-practice/:shareId/sessions/:sid/track                { id, name(艇番), color, points, bounds, tRange, excludedIntervals? }
//   GET    /api/shared-practice/:shareId/analysis?with=sid,sid              { boats, vmg }(風軸・タック/ジャイブ・VMG。形は domain/dayAnalysis.js)。with は地図に重ねる自分の記録(自分のもの以外は無視)
//   GET    /api/shared-practice/:shareId/videos/:vid/stream | /media         再生(練習動画と同じ処理 createVideoStreamer)
//   POST   /api/shared-practice/:shareId/comments { targetType: day|session|video, targetId, positionMs?, tag?, text, atMs?, attributes? } → 201 で 1 件(上のコメントの形)。permission が comment のときだけ(view は 403)
//          時刻・走り・レース(018)は通常のコメントと同じように保存する。走りとレースは、この共有で見える記録だけから決める(レースは開いた人が読めるものだけ)。
//          撮影対象の艇が共有で見えない動画は、多数決にせず、走りもレースも付けない。
//          メンション(空でない mentions)と note は受け付けない(422)。応答に宛先(userId を含む)は出さない。
// 共有で読めるものは、通常の練習日 API とは別の規則 domain/comments.js の readableViaShare:
//   team = org・public の確定した記録とその日の再生できる動画すべて / own = 作った人が持ち主の記録(private も)と、作った人が上げた動画だけ。反省は出さない。
//   練習日のコメントは開いた人に読める(own では、作った人と読んでいる本人が書いた分だけ。部員と team は全部)。見えない記録・動画のコメントは出さない。
//   通常の練習日・コメント・記録の API の読める範囲は、リンクを開いても変わらない。
// 作った人が退会・退部(team は管理者でなくなった)・練習日が無くなったら、開いた人にも読めない(新しく開けない)。停止(revoked_at)は新しく開けなくするだけで、開いた人の許可は残る。
// ブロック(017)した人がアップロードした動画は、共有された練習の動画・再生から外し(その動画へのコメントも出さない)、ブロックした人が書いたコメントも外す(ctx.getBlocked)。
// 記録・航跡・共有リンクそのものは隠さない。
// 応答に出す人の情報は表示名(sharedByName・authorName)だけ。乗員(crew)・userId・メールは出さない。自分のコメントは isMine で分かる。
// 未ログイン・共有ログインは 401、本文を待つ間に退会していたら 401、読めない・開いていないものは同じ 404。エラーは { error: { code, message } }。
import { send } from './http.js';
import { err, readJson } from './jsonApi.js';
import { displayNameFor } from '../domain/displayName.js';
import { validateCommentCreate, orderedAttributes, shareScopeFor, shareUsable, readableViaShare } from '../domain/comments.js';
import { validateShareCreate, validateShareOpen } from '../domain/shares.js';
import { blockedOf } from '../blocking.js';

const dec = (s) => { try { return decodeURIComponent(s); } catch { return null; } };

const ROUTES = [
  ['POST', /^\/api\/shares$/, 'create'],
  ['GET', /^\/api\/shares$/, 'listMine'],
  ['POST', /^\/api\/shares\/open$/, 'open'],
  ['DELETE', /^\/api\/shares\/([^/]+)$/, 'revoke'],
  ['GET', /^\/api\/shared-practice$/, 'listShared'],
  ['GET', /^\/api\/shared-practice\/([^/]+)$/, 'detail'],
  ['GET', /^\/api\/shared-practice\/([^/]+)\/analysis$/, 'analysis'],
  ['GET', /^\/api\/shared-practice\/([^/]+)\/sessions\/([^/]+)\/track$/, 'track'],
  ['GET', /^\/api\/shared-practice\/([^/]+)\/videos\/([^/]+)\/stream$/, 'stream'],
  ['GET', /^\/api\/shared-practice\/([^/]+)\/videos\/([^/]+)\/media$/, 'media'],
  ['POST', /^\/api\/shared-practice\/([^/]+)\/comments$/, 'comment'],
];
// 本文を読むルート(読んだあとに退会していないかも確かめる)。
const WITH_BODY = new Set(['create', 'open', 'comment']);
// 共有された練習の解析に重ねる自分の記録の上限。
const WITH_MAX = 10;
const NEEDS_STREAMER = new Set(['stream', 'media']);

export function createSharesRoute({ shares, access, accounts, sessions, comments, streamer = null, analyzeDay = null, moment = null, baseUrl, now = () => Date.now() }) {
  const base = String(baseUrl || 'http://localhost:8000').replace(/\/+$/, '');

  // 本文(JSON)を読む。読めなければ応答を送って undefined。
  const readBody = async (req, res) => {
    try { return await readJson(req); } catch (e) {
      if (e.code === 'too_large') err(res, 413, 'too_large', '本文が大きすぎます');
      else err(res, 422, 'invalid_input', 'JSON を読めません');
      return undefined;
    }
  };

  // 表示名だけ(旧名簿の氏名は使わない)。退会した人は匿名の表示。
  const nameOf = (uid) => {
    const u = accounts.getUser(uid);
    return displayNameFor(u && u.deleted_at == null ? u : { id: uid });
  };
  // リンクを作った人が、リンクの約束(練習日の組織の部員・team は管理者)を今も守れるか。
  const creatorOf = (userId, day) => {
    const u = accounts.getUser(userId);
    const orgId = day.org_id;
    return {
      active: !!u && u.deleted_at == null,
      isMember: orgId != null && !!accounts.isMember(orgId, userId),
      isAdmin: orgId != null && !!accounts.isOrgAdmin(orgId, userId),
    };
  };
  const usable = (share, day) => !!day && shareUsable(share, day, creatorOf(share.createdByUserId, day));

  // 開いた人 me が共有 shareId から読める中身 { share, view }。開いていない・効かない・読めないは null(同じ 404)。
  // ブロックした人(blocked)がアップロードした動画は view.videos から外す(一覧・再生・コメントの対象のどれにも出ない)。
  const resolve = (me, shareId, blocked) => {
    const share = shares.get(shareId);
    if (!share || !shares.hasGrant(share.id, me.userId)) return null;
    const parts = access.partsOfDay(share.practiceDayId);
    if (!parts) return null;
    const view = readableViaShare(me, share, parts, { grant: true, creator: creatorOf(share.createdByUserId, parts.day) });
    return view ? { share, view: { ...view, videos: view.videos.filter((v) => !blocked.has(v.uploaderUserId)) } } : null;
  };

  // ---- 応答の形 ----
  const shareJson = (s) => ({ id: s.id, token: s.token, permission: s.permission, scope: s.scope, url: `${base}/s/${s.token}` });
  const sessionJson = (s) => ({ id: s.id, role: s.role ?? 'sailing', boatNo: s.boat_no ?? '', startedMs: s.started_ms ?? null, endedMs: s.ended_ms ?? null });
  // 動画の撮影対象は、見える記録だけ(見えない記録の id は出さない)。アップロードした人・ファイル名・保存先は出さない。
  const videoJson = (v, visibleSessionIds) => ({
    id: v.id, durationS: v.durationS, recordedAt: v.recordedAt, offsetMs: v.offsetMs,
    targetSessionId: v.targetSessionId != null && visibleSessionIds.has(v.targetSessionId) ? v.targetSessionId : null,
    alsoInShot: (v.alsoInShot ?? []).filter((id) => visibleSessionIds.has(id)),
  });
  const trackJson = (s, t) => ({
    id: s.id, name: s.boat_no ?? '', color: t.color ?? null, points: t.points, bounds: t.bounds, tRange: t.tRange,
    ...(Array.isArray(t.excludedIntervals) ? { excludedIntervals: t.excludedIntervals } : {}),
  });
  // コメント: 書いた人は表示名だけ(userId は出さない)。
  const commentJsonOf = (me) => {
    const names = new Map();
    const name = (uid) => { if (!names.has(uid)) names.set(uid, nameOf(uid)); return names.get(uid); };
    return (c) => ({
      id: c.id, targetType: c.targetType, targetId: c.targetId, positionMs: c.positionMs, tag: c.tag, text: c.text,
      createdAt: c.createdAt, updatedAt: c.updatedAt, authorName: name(c.authorUserId), isMine: c.authorUserId === me.userId,
    });
  };

  const notFound = (res, what) => err(res, 404, 'not_found', `${what}が見つかりません`);

  // コメントを付ける対象が見える中身にあれば、コメントの組織(組織の練習日はその組織、個人の練習日は null)。見えなければ undefined。
  const orgOfTarget = (view, { targetType, targetId }) => {
    if (targetType === 'day') return targetId === view.day.id ? (view.day.org_id ?? null) : undefined;
    if (targetType === 'session') {
      const s = view.sessions.find((x) => x.id === targetId);
      return s ? (s.org_id ?? view.day.org_id ?? null) : undefined;
    }
    const v = view.videos.find((x) => x.id === targetId);
    return v ? v.orgId : undefined;
  };

  // ---- 各ルート。ctx = { req, res, me(主体), body, m(正規表現の一致。ID は復号済み) } ----
  const H = {
    // リンクを作る
    create({ res, me, body }) {
      const v = validateShareCreate(body);
      if (!v.ok) return err(res, 422, 'invalid_input', v.message);
      const seen = access.day(me, v.value.practiceDayId);
      if (!seen) return notFound(res, '練習日');
      const { day } = seen;
      const scope = shareScopeFor(me, day, { isOrgAdmin: day.org_id != null && !!accounts.isOrgAdmin(day.org_id, me.userId) });
      if (!scope) return err(res, 403, 'forbidden', 'この練習日の共有リンクは作れません');
      const key = { practiceDayId: day.id, createdByUserId: me.userId, permission: v.value.permission, scope };
      const found = shares.findActive(key);
      if (found) return send(res, 200, shareJson(found));
      return send(res, 201, shareJson(shares.insert({ ...key, now: now() })));
    },

    listMine({ req, res, me }) {
      const dayId = new URL(req.url, 'http://localhost').searchParams.get('practiceDayId');
      if (!dayId) return err(res, 422, 'invalid_input', 'practiceDayId を指定してください');
      const seen = access.day(me, dayId);
      if (!seen) return notFound(res, '練習日');
      const creator = creatorOf(me.userId, seen.day);
      const rows = shares.listActive({ practiceDayId: seen.day.id, createdByUserId: me.userId }).filter((s) => shareUsable(s, seen.day, creator));
      return send(res, 200, rows.map(shareJson));
    },

    // 停止。作った人か練習日の組織の管理者(ほかの人には、リンクは無いのと同じ 404)。停止済みでも 204。
    revoke({ res, me, m }) {
      const share = shares.get(m[1]);
      if (!share) return notFound(res, 'リンク');
      const day = shares.dayOf(share.practiceDayId);
      const isAdmin = day?.org_id != null && !!accounts.isOrgAdmin(day.org_id, me.userId);
      if (share.createdByUserId !== me.userId && !isAdmin) return notFound(res, 'リンク');
      shares.revoke(share.id, now());
      return res.writeHead(204, { 'cache-control': 'no-store' }).end();
    },

    // 開く。無効・停止済み・作った人が効かせられないものは区別せず 404。
    open({ res, me, body }) {
      const v = validateShareOpen(body);
      if (!v.ok) return err(res, 422, 'invalid_input', v.message);
      const share = shares.getByToken(v.value.token);
      if (!share || share.revokedAt != null || !usable(share, shares.dayOf(share.practiceDayId))) return notFound(res, 'リンク');
      shares.grant({ shareId: share.id, userId: me.userId, now: now() });
      return send(res, 200, { shareId: share.id, practiceDayId: share.practiceDayId, permission: share.permission });
    },

    // ---- 開いた人が読む ----
    listShared({ res, me }) {
      const rows = shares.listGrantedTo(me.userId).filter((r) => usable(r.share, r.day));
      rows.sort((a, b) => (a.day.date < b.day.date ? 1 : a.day.date > b.day.date ? -1 : 0)); // 安定: 同じ日は開いた新しい順のまま
      return send(res, 200, rows.map(({ share, day }) => ({
        shareId: share.id, practiceDayId: share.practiceDayId, date: day.date, name: day.legacy_name, sharedByName: nameOf(share.createdByUserId), permission: share.permission,
      })));
    },

    detail({ res, me, m, blocked }) {
      const r = resolve(me, m[1], blocked);
      if (!r) return notFound(res, '共有された練習');
      const { share, view } = r;
      const visible = new Set(view.sessions.map((s) => s.id));
      const authors = view.dayCommentAuthorIds; // 練習日のコメントを書いた人の絞り込み(null は全部)
      const rows = comments.listByTargets({ day: [view.day.id], session: [...visible], video: view.videos.map((v) => v.id) })
        .filter((c) => c.targetType !== 'day' || !authors || authors.includes(c.authorUserId))
        .filter((c) => !blocked.has(c.authorUserId));
      const toJson = commentJsonOf(me);
      return send(res, 200, {
        practiceDay: { id: view.day.id, date: view.day.date, name: view.day.legacy_name ?? null },
        permission: share.permission,
        sharedByName: nameOf(share.createdByUserId),
        sessions: view.sessions.map(sessionJson),
        videos: view.videos.map((v) => videoJson(v, visible)),
        comments: rows.map(toJson),
      });
    },

    track({ res, me, m, blocked }) {
      const r = resolve(me, m[1], blocked);
      const s = r?.view.sessions.find((x) => x.id === m[2]);
      if (!s) return notFound(res, '記録');
      const t = sessions.track(s.id);
      if (!t) return notFound(res, '記録');
      return send(res, 200, trackJson(s, t));
    },

    analysis({ req, res, me, m, blocked }) {
      const r = resolve(me, m[1], blocked);
      if (!r) return notFound(res, '共有された練習');
      if (!analyzeDay) return err(res, 503, 'unavailable', 'このサーバでは使えません');
      const known = new Set(r.view.sessions.map((s) => s.id));
      const ids = (new URL(req.url, 'http://localhost').searchParams.get('with') ?? '').split(',').filter(Boolean);
      const mine = [...new Set(ids)].slice(0, WITH_MAX).filter((id) => !known.has(id)).map((id) => sessions.get(id))
        .filter((s) => s && s.owner_user_id === me.userId);
      return send(res, 200, analyzeDay([...r.view.sessions, ...mine].filter((s) => s.status === 'finalized')));
    },

    stream({ res, me, m, blocked }) {
      const r = resolve(me, m[1], blocked);
      const v = r?.view.videos.find((x) => x.id === m[2]);
      if (!v) return notFound(res, '動画');
      return streamer.stream(res, v, `/api/shared-practice/${r.share.id}/videos/${v.id}/media`);
    },

    media({ req, res, me, m, blocked }) {
      const r = resolve(me, m[1], blocked);
      const v = r?.view.videos.find((x) => x.id === m[2]);
      if (!v) return notFound(res, '動画');
      return streamer.media(req, res, v);
    },

    comment({ res, me, body, m, blocked }) {
      const r = resolve(me, m[1], blocked);
      if (!r) return notFound(res, '共有された練習');
      if (!r.view.canComment) return err(res, 403, 'forbidden', 'このリンクではコメントを書けません');
      const m0 = body?.mentions;
      if (m0 !== undefined && m0 !== null && !(Array.isArray(m0) && m0.length === 0)) return err(res, 422, 'invalid_input', '共有された練習ではメンションできません');
      if (body?.targetType === 'note') return err(res, 422, 'invalid_input', '共有された練習に note は書けません');
      const v = validateCommentCreate(body);
      if (!v.ok) return err(res, 422, 'invalid_input', v.message);
      const orgId = orgOfTarget(r.view, v.value);
      if (orgId === undefined) return notFound(res, '対象');
      const { targetType, targetId, positionMs } = v.value;
      // sessionRows: 走りの多数決とレースは、この共有で見える記録だけから決める。
      const found = moment?.resolve(me, { targetType, targetId, positionMs, atMs: v.value.atMs, sessionRows: r.view.sessions })
        ?? { atMs: v.value.atMs, sail: null, raceId: null };
      const c = comments.insert({
        ...v.value, atMs: found.atMs, raceId: found.raceId, attributes: orderedAttributes([...v.value.attributes, found.sail]),
        orgId, authorUserId: me.userId, now: now(),
      });
      return send(res, 201, commentJsonOf(me)(c));
    },
  };

  return async function sharesRoute(req, res, ctx) {
    const { path, method } = ctx;
    if (path !== '/api/shares' && !path.startsWith('/api/shares/') && path !== '/api/shared-practice' && !path.startsWith('/api/shared-practice/')) return false;
    let hit = null; let m = null;
    for (const [meth, re, name] of ROUTES) {
      if (meth !== method) continue;
      m = re.exec(path);
      if (m) { hit = name; break; }
    }
    if (!hit) return false;
    if (!shares || !access || !accounts || !comments || !sessions || (NEEDS_STREAMER.has(hit) && !streamer)) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
    const subject = ctx.getSubject();
    if (subject?.orgForbidden) { err(res, 403, 'org_forbidden', '所属していない組織です'); return true; }
    const me = subject?.kind === 'user' ? subject : null;
    if (!me) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
    // 壊れた % エスケープは、どれにも当たらない ID(空)として扱う。
    const seg = [null, ...m.slice(1).map((s) => dec(s) ?? '')];

    let body;
    if (WITH_BODY.has(hit)) {
      body = await readBody(req, res);
      if (body === undefined) return true;
      if (accounts.isGone(me.userId)) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; } // 本文を待つ間に退会した
    }
    await H[hit]({ req, res, me, body, m: seg, blocked: blockedOf(ctx) });
    return true;
  };
}

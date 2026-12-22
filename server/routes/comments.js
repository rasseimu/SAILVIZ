// server/routes/comments.js
// アプリ向け API のうちコメント(016。練習日・記録・動画につく。旧 /api/video-comments とは別の表 comments)。
//   GET    /api/comments?dayId=      { comments: [...] }  その練習日(組織の部員・個人の持ち主だけ)と、そこで主体が読める記録・動画への全コメント(createdAt の昇順)
//   POST   /api/comments             { targetType: day|session|video, targetId, positionMs?, tag?: good|issue, text } → 201 で 1 件
//   PATCH  /api/comments/:id         { text?, tag? } → 1 件(本人だけ)
//   DELETE /api/comments/:id         → 204(本人か、コメントの組織の管理者)
// 1 件: { id, targetType, targetId, positionMs, tag, text, createdAt, updatedAt, author: { userId, name, accountKind }, canEdit, canDelete }
// positionMs は動画のコメントだけ必須(ほかに付けたら 422)。text は 1〜1000 字。
// 対象を読めるか(練習日・記録・動画)は practiceAccess.js(domain/comments.js の readableInDay)。読めない対象は無い対象と同じ 404。
// 練習日のコメントは、組織の練習日ならその組織の部員、個人の練習日なら持ち主だけ(公開の記録があって練習日が見えるだけの人には、読み書きも件数も出さない)。
// コメントの組織(org_id)は対象の組織(個人の練習日は null)。PATCH・DELETE は、対象が読めなくなった人には 404。
// ブロック(017)した人が書いたコメントと、ブロックした人がアップロードした動画へのコメントは、一覧(GET)から外す(自分がブロックした人の分だけ。ctx.getBlocked)。
// 名前は動画の瞬間コメントと同じ createCommentPresenter。ただし旧名簿の名前は、その組織の部員にだけ見せる(外の人には表示名)。
// 未ログインは 401、本文を待つ間に退会していたら 401。エラーは { error: { code, message } }。
import { send } from './http.js';
import { err, readJson } from './jsonApi.js';
import { createCommentPresenter } from './videoComments.js';
import { isMemberOfOrg } from '../domain/policy.js';
import { blockedOf } from '../blocking.js';
import {
  validateCommentCreate, validateCommentPatch, canEditComment, canDeleteComment,
} from '../domain/comments.js';

const dec = (s) => { try { return decodeURIComponent(s); } catch { return null; } };

export function createCommentsRoute({ comments, access, accounts, now = () => Date.now() }) {
  const presenter = accounts ? createCommentPresenter(accounts) : null;

  // 本文(JSON)を読む。読めなければ応答を送って undefined。
  const body = async (req, res) => {
    try { return await readJson(req); } catch (e) {
      if (e.code === 'too_large') err(res, 413, 'too_large', '本文が大きすぎます');
      else err(res, 422, 'invalid_input', 'JSON を読めません');
      return undefined;
    }
  };

  // コメント 1 行 → API の形。名簿・管理者の判定は、リクエストの中で組織ごとに 1 回だけ引く。
  const jsonOf = (subject) => {
    const names = new Map(); const admins = new Map(); const kinds = new Map();
    const nameOf = (orgId, uid) => {
      const key = orgId != null && isMemberOfOrg(subject, orgId) ? orgId : null; // 旧名簿の名前は部員にだけ
      if (!names.has(key)) names.set(key, presenter.nameResolver(key));
      return names.get(key)(uid);
    };
    const adminOf = (orgId) => {
      if (orgId == null) return false;
      if (!admins.has(orgId)) admins.set(orgId, presenter.isAdminOf(subject, orgId));
      return admins.get(orgId);
    };
    const kindOf = (uid) => {
      if (!kinds.has(uid)) { const u = accounts.getUser(uid); kinds.set(uid, u && u.deleted_at == null ? (u.account_kind ?? null) : null); }
      return kinds.get(uid);
    };
    return (c) => ({
      id: c.id,
      targetType: c.targetType,
      targetId: c.targetId,
      positionMs: c.positionMs,
      tag: c.tag,
      text: c.text,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      author: { userId: c.authorUserId, name: nameOf(c.orgId, c.authorUserId), accountKind: kindOf(c.authorUserId) },
      canEdit: canEditComment(subject, c),
      canDelete: canDeleteComment(subject, c, { isOrgAdmin: adminOf(c.orgId) }),
    });
  };

  return async function commentsRoute(req, res, ctx) {
    const { path, method } = ctx;
    const collection = path === '/api/comments';
    const one = collection ? null : /^\/api\/comments\/([^/]+)$/.exec(path);
    if (!collection && !one) return false;
    if (!(collection ? ['GET', 'POST'] : ['PATCH', 'DELETE']).includes(method)) return false;
    if (!comments || !access || !accounts) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
    const subject = ctx.getSubject();
    if (subject?.orgForbidden) { err(res, 403, 'org_forbidden', '所属していない組織です'); return true; }
    const me = subject?.kind === 'user' ? subject : null;
    if (!me) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
    const gone = () => { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }; // 本文を待つ間に退会した
    const notFound = (what) => { err(res, 404, 'not_found', `${what}が見つかりません`); return true; };

    if (collection && method === 'GET') {
      const dayId = new URL(req.url, 'http://localhost').searchParams.get('dayId');
      if (!dayId) { err(res, 422, 'invalid_input', 'dayId を指定してください'); return true; }
      const v = access.day(subject, dayId);
      if (!v) return notFound('練習日');
      // 練習日のコメントは組織の部員(個人の練習日は持ち主)だけ。ほかの人には、読める記録・動画のコメントだけを返す。
      // ブロックした人のコメントと、その人の動画(一覧から外れる)へのコメントは出さない。
      const blocked = blockedOf(ctx);
      const rows = comments.listByTargets({
        day: v.dayComments ? [v.day.id] : [], session: v.sessions.map((s) => s.id), video: v.videos.filter((x) => !blocked.has(x.uploaderUserId)).map((x) => x.id),
      }).filter((c) => !blocked.has(c.authorUserId));
      const toJson = jsonOf(subject);
      send(res, 200, { comments: rows.map(toJson) });
      return true;
    }

    if (collection) { // POST
      const b = await body(req, res);
      if (b === undefined) return true;
      if (accounts.isGone(me.userId)) return gone();
      const v = validateCommentCreate(b);
      if (!v.ok) { err(res, 422, 'invalid_input', v.message); return true; }
      const t = access.target(subject, v.value.targetType, v.value.targetId);
      if (!t) return notFound('対象');
      const c = comments.insert({ ...v.value, orgId: t.orgId, authorUserId: me.userId, now: now() });
      send(res, 201, jsonOf(subject)(c));
      return true;
    }

    // PATCH・DELETE。無いコメントと読めない対象のコメントは、同じ 404。
    const id = dec(one[1]);
    const c = id == null ? null : comments.get(id);
    if (!c || !access.target(subject, c.targetType, c.targetId)) return notFound('コメント');

    if (method === 'DELETE') {
      const isOrgAdmin = c.orgId != null && presenter.isAdminOf(subject, c.orgId);
      if (!canDeleteComment(subject, c, { isOrgAdmin })) { err(res, 403, 'forbidden', 'コメントを消す権限がありません'); return true; }
      comments.remove(c.id);
      res.writeHead(204, { 'cache-control': 'no-store' }).end();
      return true;
    }

    if (!canEditComment(subject, c)) { err(res, 403, 'forbidden', 'コメントを書き換える権限がありません'); return true; }
    const b = await body(req, res);
    if (b === undefined) return true;
    if (accounts.isGone(me.userId)) return gone();
    const v = validateCommentPatch(b);
    if (!v.ok) { err(res, 422, 'invalid_input', v.message); return true; }
    const updated = comments.update(c.id, v.value, now());
    if (!updated) return notFound('コメント'); // 読んだ後に消えた
    send(res, 200, jsonOf(subject)(updated));
    return true;
  };
}

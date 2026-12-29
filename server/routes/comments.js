// server/routes/comments.js
// アプリ向け API のうちコメント(016・018。練習日・記録・動画につく。note は反省ページで書いた反省。旧 /api/video-comments とは別の表 comments)。
//   GET    /api/comments?dayId=      { comments: [...] }  その練習日(組織の部員・個人の持ち主だけ)と、そこで主体が読める記録・動画への全コメント(createdAt の昇順)
//   POST   /api/comments             { targetType: day|session|video|note|goal|comment, targetId, positionMs?, tag?: good|issue, text, atMs?, attributes?, mentions?, practiceDate?, orgId? } → 201 で 1 件
//   PATCH  /api/comments/:id         { text?, tag?, attributes?, mentions? } → 1 件(本人だけ。送ったキーだけ変える)
//   DELETE /api/comments/:id         → 204(本人か、コメントの組織の管理者)
//   GET    /api/comments/mention-candidates?targetType=day|session|video&targetId=  → { candidates: [{ userId, name }] }
// 1 件: { id, targetType, targetId, positionMs, tag, text, createdAt, updatedAt, author: { userId, name, accountKind }, canEdit, canDelete,
//         atMs, attributes: [rig|start|upwind|reach|downwind|tactics], raceId, mentions: [{ userId, name }] }
// positionMs は動画のコメントだけ必須(ほかに付けたら 422)。text は 1〜1000 字。
// atMs は day・session だけ(動画はサーバが 撮影開始 + ずれ補正 + positionMs で求める)。作成時に 1 回だけ、その時刻の走り(upwind・reach・downwind)を
// attributes に足し、開催中のレースを raceId に入れる(commentMomentService.js)。以降は計算し直さない。判定に失敗してもコメントは保存する。
// mentions は userId の配列(20 人まで)。下の候補の規則に無い人が含まれたら 422。PATCH では、すでに宛先の人はそのまま残せる(読めなくなっていても直せる。読む側は別に絞る)。
// note は本人だけが読める(組織の管理者も不可)。targetId は省く(付けるなら自分の ID)。mentions・positionMs・tag・atMs は付けられない。
// practiceDate(どの日の練習の反省か。YYYY-MM-DD)は note だけ。応答には入れず、反省の一覧(routes/reflectionFeed.js の group=day)が使う。
// note に orgId を付けると、その組織の部員に見せる(023。付けなければ本人だけ)。応答には入れない。
// goal(targetId は「書いた人の ID:日付」)は部員に見せた目標へのコメント、comment(targetId はコメントの ID)は返信。どちらも text と attributes だけ(023)。
//   一覧は routes/progressBoard.js だけが返す(アプリの反省の一覧・練習日の一覧には出ない)。
// 候補(メンションできる人)は、対象の組織の部員のうち対象を読める人(自分を含み、ブロックした人を除く)。組織の無い対象と、組織の外の人には空(部員の一覧を外へ出さない)。
// 対象を読めるか(練習日・記録・動画・note)は practiceAccess.js(domain/comments.js の readableInDay・canReadNote)。読めない対象は無い対象と同じ 404。
// 練習日のコメントは、組織の練習日ならその組織の部員、個人の練習日なら持ち主だけ(公開の記録があって練習日が見えるだけの人には、読み書きも件数も出さない)。
// コメントの組織(org_id)は対象の組織(個人の練習日と note は null)。PATCH・DELETE は、対象が読めなくなった人には 404。
// ブロック(017)した人が書いたコメントと、ブロックした人がアップロードした動画へのコメントは、一覧(GET)から外す(自分がブロックした人の分だけ。ctx.getBlocked)。
// 名前は動画の瞬間コメントと同じ createCommentPresenter。ただし旧名簿の名前は、その組織の部員にだけ見せる(外の人には表示名)。
// 未ログインは 401、本文を待つ間に退会していたら 401。エラーは { error: { code, message } }。
import { send } from './http.js';
import { err, readJson } from './jsonApi.js';
import { createCommentPresenter } from './videoComments.js';
import { isMemberOfOrg } from '../domain/policy.js';
import { blockedOf } from '../blocking.js';
import { userSubject } from '../compatPrincipal.js';
import {
  validateCommentCreate, validateCommentPatch, canEditComment, canDeleteComment, orderedAttributes,
} from '../domain/comments.js';

const dec = (s) => { try { return decodeURIComponent(s); } catch { return null; } };
const CANDIDATES_PATH = '/api/comments/mention-candidates';
const CANDIDATE_TYPES = ['day', 'session', 'video'];

// コメント(commentsRepo の行)を API の 1 件にする部品(反省の一覧 routes/reflectionFeed.js と共用)。
//   createCommentJson(accounts)(subject) → { toJson(c), nameOf(orgId, userId) }
// 名簿・管理者の判定は、toJson を作り直すまで(=リクエストの中で)組織ごとに 1 回だけ引く。
export function createCommentJson(accounts) {
  const presenter = createCommentPresenter(accounts);
  return (subject) => {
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
    const toJson = (c) => ({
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
      atMs: c.atMs,
      attributes: c.attributes,
      raceId: c.raceId,
      mentions: c.mentions.map((uid) => ({ userId: uid, name: nameOf(c.orgId, uid) })),
    });
    return { toJson, nameOf };
  };
}

export function createCommentsRoute({ comments, access, accounts, moment = null, now = () => Date.now() }) {
  const presenter = accounts ? createCommentPresenter(accounts) : null;
  const jsonFor = accounts ? createCommentJson(accounts) : null;

  // 本文(JSON)を読む。読めなければ応答を送って undefined。
  const body = async (req, res) => {
    try { return await readJson(req); } catch (e) {
      if (e.code === 'too_large') err(res, 413, 'too_large', '本文が大きすぎます');
      else err(res, 422, 'invalid_input', 'JSON を読めません');
      return undefined;
    }
  };

  // メンションできる人の規則(候補の API と、POST・PATCH の宛先の確認が同じものを使う)。t は access.target の結果。→ (userId) => boolean
  // 対象の組織の部員で、対象を読めて(主体を作って access.target で調べる)、書く人がブロックしていない人。書く人も部員。組織の無い対象は誰も指せない。
  const mentionable = (subject, t, targetType, targetId, blocked) => {
    const writerIsMember = t.orgId != null && isMemberOfOrg(subject, t.orgId);
    return (userId) => writerIsMember && !blocked.has(userId) && !accounts.isGone(userId)
      && accounts.isMember(t.orgId, userId) && !!access.target(userSubject(accounts, userId), targetType, targetId);
  };
  const badMention = (res) => { err(res, 422, 'invalid_input', 'メンションできない人が含まれています'); return true; };

  return async function commentsRoute(req, res, ctx) {
    const { path, method } = ctx;
    const candidates = path === CANDIDATES_PATH && method === 'GET';
    const collection = path === '/api/comments';
    const one = collection || candidates ? null : /^\/api\/comments\/([^/]+)$/.exec(path);
    if (!candidates && !collection && !one) return false;
    if (!candidates && !(collection ? ['GET', 'POST'] : ['PATCH', 'DELETE']).includes(method)) return false;
    if (!comments || !access || !accounts) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
    const subject = ctx.getSubject();
    if (subject?.orgForbidden) { err(res, 403, 'org_forbidden', '所属していない組織です'); return true; }
    const me = subject?.kind === 'user' ? subject : null;
    if (!me) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
    const gone = () => { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }; // 本文を待つ間に退会した
    const notFound = (what) => { err(res, 404, 'not_found', `${what}が見つかりません`); return true; };

    if (candidates) {
      const q = new URL(req.url, 'http://localhost').searchParams;
      const targetType = q.get('targetType');
      const targetId = q.get('targetId');
      if (!CANDIDATE_TYPES.includes(targetType) || !targetId) {
        err(res, 422, 'invalid_input', `targetType(${CANDIDATE_TYPES.join('・')})と targetId を指定してください`);
        return true;
      }
      const t = access.target(subject, targetType, targetId);
      if (!t) return notFound('対象');
      const { nameOf } = jsonFor(subject);
      const members = t.orgId == null ? [] : accounts.listMembers(t.orgId);
      send(res, 200, {
        candidates: members.map((m) => m.user_id).filter(mentionable(subject, t, targetType, targetId, blockedOf(ctx)))
          .map((uid) => ({ userId: uid, name: nameOf(t.orgId, uid) })),
      });
      return true;
    }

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
      const { toJson } = jsonFor(subject);
      send(res, 200, { comments: rows.map(toJson) });
      return true;
    }

    if (collection) { // POST
      const b = await body(req, res);
      if (b === undefined) return true;
      if (accounts.isGone(me.userId)) return gone();
      const v = validateCommentCreate(b, { userId: me.userId });
      if (!v.ok) { err(res, 422, 'invalid_input', v.message); return true; }
      const { targetType, targetId, positionMs, mentions } = v.value;
      let t = access.target(subject, targetType, targetId);
      if (!t) return notFound('対象');
      const { shareOrgId } = v.value;
      if (shareOrgId != null) { // 部員に見せる反省(023)
        if (!accounts.getOrg(shareOrgId) || !accounts.isMember(shareOrgId, me.userId)) return notFound('組織');
        t = { orgId: shareOrgId };
      }
      if (!mentions.every(mentionable(subject, t, targetType, targetId, blockedOf(ctx)))) return badMention(res);
      // 時刻・走り・レースは、ここで 1 回だけ決めて保存する(例外は投げない)。
      const found = moment?.resolve(subject, { targetType, targetId, positionMs, atMs: v.value.atMs }) ?? { atMs: v.value.atMs, sail: null, raceId: null };
      const c = comments.insert({
        ...v.value, atMs: found.atMs, raceId: found.raceId,
        attributes: orderedAttributes([...v.value.attributes, found.sail]),
        orgId: t.orgId, authorUserId: me.userId, now: now(),
      });
      send(res, 201, jsonFor(subject).toJson(c));
      return true;
    }

    // PATCH・DELETE。無いコメントと読めない対象のコメントは、同じ 404。
    const id = dec(one[1]);
    const c = id == null ? null : comments.get(id);
    const target = c ? access.target(subject, c.targetType, c.targetId) : null;
    if (!target) return notFound('コメント');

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
    const v = validateCommentPatch(b, { targetType: c.targetType });
    if (!v.ok) { err(res, 422, 'invalid_input', v.message); return true; }
    const added = (v.value.mentions ?? []).filter((uid) => !c.mentions.includes(uid));
    if (!added.every(mentionable(subject, target, c.targetType, c.targetId, blockedOf(ctx)))) return badMention(res);
    const updated = comments.update(c.id, v.value, now());
    if (!updated) return notFound('コメント'); // 読んだ後に消えた
    send(res, 200, jsonFor(subject).toJson(updated));
    return true;
  };
}

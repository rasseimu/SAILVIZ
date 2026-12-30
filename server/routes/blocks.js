// server/routes/blocks.js
// アプリ向け API のうちユーザーのブロック(017。user_blocks)。設計書 docs/superpowers/specs/2026-12-22-practice-delete-block-design.md の「ブロック(サーバ)」。
//   POST   /api/blocks { targetType: race|video|comment|photo, targetId } → 201 { block: { id, displayName, createdAt } }(同じ人を既にブロックしていれば 200 で同じ形・同じ id)
//   GET    /api/blocks      → { blocks: [{ id, displayName, createdAt }] }(新しい順)
//   DELETE /api/blocks/:id  → 204(自分のブロックだけ。ほかの人のもの・無い id は 404)
// ブロックは、見ているコンテンツから作る。サーバがその作成者を割り出す(相手の userId・メールは受け取らず、応答にも出さない。出すのは表示名だけ)。
//   レース = 作った人(races.created_by_user_id)、動画・写真 = アップロードした人(uploader_user_id)、
//   コメント = 書いた人(comments.author_user_id。旧動画コメント video_comments の id も comment で受ける)。
// 作れる条件: その対象を読めること(通報と同じ規則 server/targetAccess.js。読めない対象は無い対象と同じ 404)、作成者がいること(いない・退会済みは 404)、
// 作成者が自分でないこと(自分なら 422 invalid_input)。
// 名前: 作成者の名前をその対象の API が出さないときは、アカウントの表示名を出さない。全体公開のレース(レースの API は作成者の名前を出さない)は「レースの作成者」、
// 組織の部員でなく、レースに共有された動画としてしか読めない動画は「動画の投稿者」を、応答(201・同じ人の 200)にも一覧にも出す(user_blocks.label に保存)。
// 組織限定のレース・組織の動画・コメント(旧動画コメント含む)は、それぞれの API が名前を出すので、表示名を出す。
// ブロックで何が隠れるかは、各ルート(コメント・動画・レースの一覧・詳細・再生)が api.js の ctx.getBlocked() を使って決める。ここは作る・一覧・解除だけ。
// 未ログイン・共有ログインは 401、本文を待つ間に退会していたら 401。エラーは { error: { code, message } }。
import { send } from './http.js';
import { err, readJson } from './jsonApi.js';
import { displayNameFor } from '../domain/displayName.js';
import { validateBlock, RACE_CREATOR_LABEL, VIDEO_UPLOADER_LABEL } from '../domain/blocks.js';
import { canReadVideoComment } from '../domain/videoComments.js';
import { createTargetReadable } from '../targetAccess.js';

const dec = (s) => { try { return decodeURIComponent(s); } catch { return null; } };
const ITEM_RE = /^\/api\/blocks\/([^/]+)$/;

export function createBlocksRoute({ blocks, comments = null, access = null, accounts, races = null, videos = null, photos = null, videoComments = null, store = null, now = () => Date.now() }) {
  const readable = createTargetReadable({ comments, access, races });

  // 旧動画コメント(video_comments)を主体が読めるか(routes/videoComments.js の commentRoute と同じ規則)。読めれば行、読めなければ null。
  const oldCommentOf = (subject, id) => {
    const c = videoComments?.get(id) ?? null;
    if (!c) return null;
    const accessFor = c.scope === 'practice' && c.practiceDayId && typeof store?.getProjectAccess === 'function'
      ? { practiceAccess: store.getProjectAccess(c.practiceDayId) } : {};
    return canReadVideoComment(subject, c, accessFor) ? c : null;
  };

  // 対象を読めれば { authorId(いなければ null), label(名前を出さない対象のときの言葉。出してよいなら null) }。読めなければ undefined(= 無い対象と同じ 404)。
  const authorOf = (subject, { targetType, targetId }) => {
    if (readable(subject, { targetType, targetId })) {
      if (targetType === 'race') {
        const race = races.get(targetId);
        return { authorId: race?.createdByUserId ?? null, label: race?.visibility === 'public' ? RACE_CREATOR_LABEL : null };
      }
      if (targetType === 'video') {
        // 組織の部員として読める動画は名前を出してよい。レースの共有でしか読めない動画(ほかの組織・組織の外の人)は出さない。
        return { authorId: videos?.get(targetId)?.uploaderUserId ?? null, label: access.video(subject, targetId) ? null : VIDEO_UPLOADER_LABEL };
      }
      if (targetType === 'photo') return { authorId: photos?.get(targetId)?.uploaderUserId ?? null, label: null }; // 読めるのは部員だけ
      return { authorId: comments.get(targetId)?.authorUserId ?? null, label: null };
    }
    if (targetType === 'comment') {
      const old = oldCommentOf(subject, targetId);
      if (old) return { authorId: old.authorUserId ?? null, label: null };
    }
    return undefined;
  };

  // 表示名だけ(旧名簿の氏名は使わない)。退会した人は匿名の表示。
  const nameOf = (uid) => {
    const u = accounts.getUser(uid);
    return displayNameFor(u && u.deleted_at == null ? u : { id: uid });
  };
  // 一覧の 1 件。名前を出さない対象から作ったブロック(label あり)は、その言葉。
  const blockJson = ({ id, blockedUserId, createdAt, label }) => ({ id, displayName: label ?? nameOf(blockedUserId), createdAt });

  return async function blocksRoute(req, res, ctx) {
    const { path, method } = ctx;
    const collection = path === '/api/blocks';
    const one = collection ? null : ITEM_RE.exec(path);
    if (!collection && !one) return false;
    if (!(collection ? ['GET', 'POST'] : ['DELETE']).includes(method)) return false;
    if (!blocks || !accounts || (method === 'POST' && (!comments || !access))) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
    const subject = ctx.getSubject();
    if (subject?.orgForbidden) { err(res, 403, 'org_forbidden', '所属していない組織です'); return true; }
    const me = subject?.kind === 'user' ? subject : null;
    if (!me) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }

    if (method === 'GET') {
      send(res, 200, { blocks: blocks.list(me.userId).map(blockJson) });
      return true;
    }

    if (method === 'DELETE') {
      const id = dec(one[1]);
      if (id == null || !blocks.remove(me.userId, id)) { err(res, 404, 'not_found', 'ブロックが見つかりません'); return true; }
      res.writeHead(204, { 'cache-control': 'no-store' }).end();
      return true;
    }

    // POST
    let b;
    try { b = await readJson(req); } catch (e) {
      if (e.code === 'too_large') err(res, 413, 'too_large', '本文が大きすぎます');
      else err(res, 422, 'invalid_input', 'JSON を読めません');
      return true;
    }
    if (accounts.isGone(me.userId)) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; } // 本文を待つ間に退会した
    const v = validateBlock(b);
    if (!v.ok) { err(res, 422, 'invalid_input', v.message); return true; }
    const found = authorOf(subject, v.value);
    const authorId = found?.authorId ?? null;
    // 読めない対象・作成者がいない・退会済みは、同じ 404(だれが作ったかを、読めない人には知らせない)。
    if (authorId == null || accounts.isGone(authorId)) { err(res, 404, 'not_found', 'ブロックの対象が見つかりません'); return true; }
    if (authorId === me.userId) { err(res, 422, 'invalid_input', '自分自身はブロックできません'); return true; }
    const at = now();
    const { id, created } = blocks.add(me.userId, authorId, at, found.label);
    const row = blocks.list(me.userId).find((x) => x.id === id);
    // この応答は、この対象の API が出してよい名前だけを出す(同じ人を別の対象で既にブロックしていて、一覧に名前が出ていても、公開レースの応答には出さない)。
    send(res, created ? 201 : 200, { block: blockJson({ ...(row ?? { id, blockedUserId: authorId, createdAt: at }), label: found.label ?? row?.label ?? null }) });
    return true;
  };
}

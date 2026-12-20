// server/routes/reports.js
// アプリ向け API のうち通報(016。レース・動画・コメント)。
//   POST /api/reports   { targetType: race|video|comment, targetId, reason } → 201 { id }。reason は 1〜500 字。
// 通報できるのは、その対象を読める人だけ(読めない対象は無い対象と同じ 404)。
//   動画: practiceAccess.js の読める規則、または、その動画を共有したレースのうち主体が読めるものがある(レースの動画は、レースを読める人なら誰でも見られる)
//   コメント: その対象(practiceAccess.js)を読めること
//   レース: 全体公開はログインした全員、組織限定はその組織の部員(domain/race.js の canReadRace。レース API と同じ規則)
// 運営への通知: 送り先 reportMailTo(環境変数 REPORT_MAIL_TO)があるときだけ、既存の mailer(kind 'report')で送る。
// 送れなくても通報は残して 201(失敗はログに例外の名前だけ。例外のメッセージには宛先が入りうるので出さない)。
// 通知の本文は、種類・対象の ID・通報の ID だけ。氏名・位置・理由(自由記述で氏名が入りうる)は載せない。理由は DB の reports を見る。
// 未ログインは 401、本文を待つ間に退会していたら 401。エラーは { error: { code, message } }。
import { send } from './http.js';
import { err, readJson } from './jsonApi.js';
import { validateReport } from '../domain/comments.js';
import { canReadRace } from '../domain/race.js';

const KIND_LABEL = { race: 'レース', video: '動画', comment: 'コメント' };

export function createReportsRoute({ comments, access, accounts, races = null, mailer = null, reportMailTo = null, now = () => Date.now(), log = console.error }) {
  // 通報の対象を主体が読めるか。
  const readable = (subject, { targetType, targetId }) => {
    if (targetType === 'race') return !!races && canReadRace(subject, races.get(targetId));
    if (targetType === 'video') return !!access.video(subject, targetId) || (!!races && races.racesOfVideo(targetId).some((r) => canReadRace(subject, r)));
    const c = comments.get(targetId);
    return !!c && !!access.target(subject, c.targetType, c.targetId);
  };

  async function notify({ id, targetType, targetId }) {
    if (!reportMailTo || !mailer) return;
    const text = `SailViz に通報がありました。\n\n種類: ${KIND_LABEL[targetType]}\n対象の ID: ${targetId}\n通報の ID: ${id}\n\n理由は DB の reports(通報の ID)を確認してください。`;
    try {
      await mailer.send({ to: reportMailTo, kind: 'report', text });
    } catch (e) {
      log(`[reports] 運営への通知メールを送れませんでした: ${e?.name ?? 'Error'}`);
    }
  }

  return async function reportsRoute(req, res, ctx) {
    if (ctx.path !== '/api/reports' || ctx.method !== 'POST') return false;
    if (!comments || !access || !accounts) { err(res, 503, 'unavailable', 'このサーバでは使えません'); return true; }
    const subject = ctx.getSubject();
    if (subject?.orgForbidden) { err(res, 403, 'org_forbidden', '所属していない組織です'); return true; }
    const me = subject?.kind === 'user' ? subject : null;
    if (!me) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; }
    let b;
    try { b = await readJson(req); } catch (e) {
      if (e.code === 'too_large') err(res, 413, 'too_large', '本文が大きすぎます');
      else err(res, 422, 'invalid_input', 'JSON を読めません');
      return true;
    }
    if (accounts.isGone(me.userId)) { err(res, 401, 'unauthorized', 'ログインが必要です'); return true; } // 本文を待つ間に退会した
    const v = validateReport(b);
    if (!v.ok) { err(res, 422, 'invalid_input', v.message); return true; }
    if (!readable(subject, v.value)) { err(res, 404, 'not_found', '通報の対象が見つかりません'); return true; }
    const id = comments.insertReport({ ...v.value, reporterUserId: me.userId, now: now() });
    await notify({ id, targetType: v.value.targetType, targetId: v.value.targetId });
    send(res, 201, { id });
    return true;
  };
}

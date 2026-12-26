// src/appguide.js
// アプリ(Sailviz Field)の使い方の文面。ホームの利用説明(homeview.js)と参加ページ(account/main.js)で共用する純データ。
// 画面の画像は src/guide/ に置く。撮り直すときは、氏名・メール・使える招待リンクが写らないようにする。

// App Store のページ。null の間は、ボタンを出さず文章だけにする。
export const APP_STORE_URL = null;

const shot = (name, alt) => ({ src: `/src/guide/${name}.jpg`, alt });

// flow: true は、上から順に進む流れ(番号と矢印を付ける)。false は順番のない項目。
// steps: title(すること)、text・note(補足)、shot(画面の画像。alt は画面の説明)、store(App Store のボタンを出す)。
export const APP_GUIDE = [
  { title: 'アプリを入れて登録する', flow: true, steps: [
    { title: '「新規登録」を押し、情報を入れる', store: true,
      text: 'App Store で「Sailviz Field」を入れて開き、名前・メールアドレス・パスワード・立場を入れます。',
      shot: shot('register', 'アプリの登録画面') },
    { title: '招待コードを入れる',
      text: '部員から届いた招待リンクを、そのまま貼ります。「アカウントを作成」を押します。',
      note: 'あとからチームに入ることもできます。',
      shot: shot('invite-field', '登録画面の「所属チームの招待コード」の欄') },
    { title: '確認メールを開く', text: '届いたメールのリンクを押します。',
      shot: shot('verify', 'メールアドレスを確認したことを知らせるページ') },
    { title: '完了', text: 'アプリに戻ると、使い始められます。', shot: shot('home', 'アプリのホーム') },
  ] },
  { title: '練習を記録する', flow: true, steps: [
    { title: '「練習」で「練習を開始」を押す', shot: shot('practice-list', '「練習」の画面にある「練習を開始」') },
    { title: '艇を選び、記録を始める',
      text: '「艇番号」か「レスキュー艇」と「チーム内」を選び、「トラッキングを開始」を押します。',
      note: 'ここで画面を消しても、記録は続きます。',
      shot: shot('start', '艇と公開範囲を選ぶ画面') },
    { title: '戻ってきたら「終了」を押す', text: '記録は自動でチームに共有されます。',
      shot: shot('recording', '記録中に画面の下へ出る「終了」') },
    { title: '動画をアップロードする', text: '「練習」で今日の練習を選び、「追加」から動画を選びます。',
      shot: shot('upload', '練習日の画面にある動画の「追加」') },
  ] },
  { title: '練習を振り返る', flow: true, steps: [
    { title: '「練習」で見たい日を選ぶ', shot: shot('day-list', '「練習」に並ぶ練習日') },
    { title: '再生して、各艇の動きを見る', shot: shot('practice-day', '練習日の地図と再生バー') },
    { title: '気づいたことをコメントに書く', shot: shot('comment', '練習日の画面にあるコメントの欄') },
  ] },
  { title: 'レースに出る', beta: true, flow: true, steps: [
    { title: '「このレースに参加」を押す', text: '「レース」で出るレースを選び、艇番号と表示名を入れます。',
      shot: shot('race-join', 'レースに参加する画面') },
    { title: '出艇前に「レースを開始」を押す', shot: shot('race-start', 'レースの画面にある「レースを開始」') },
    { title: '着艇したら「終了」を押す', shot: shot('race-recording', 'レースの記録中に画面の下へ出る「終了」') },
    { title: '順位と軌跡を見る', text: 'プロテストや反省に使えます。', shot: shot('race', 'レースの結果と軌跡') },
  ] },
  { title: 'そのほか', flow: false, steps: [
    { title: '部員を招待する', text: '「設定」の「招待リンクをコピー」を押し、LINE などで送ります。部員なら誰でも送れます。',
      note: '止めたいときは、管理者が Web の「組織管理」で失効させます。',
      shot: shot('invite-copy', '設定の「招待リンクをコピー」') },
    { title: 'あとからチームに入る', text: '「設定」の「所属チーム」に、届いた招待リンクを貼ります。',
      note: '別のチームに入っている人は、リンクを Web で開いて参加します。',
      shot: shot('invite-sheet', '設定の「所属チーム」で招待コードを入れる画面') },
    { title: '目標と大会を決める', text: '「ホーム」で個人目標を押すか、「ロードマップ」の「編集」を押します。',
      note: 'チーム目標は、管理者とコーチが変えられます。', shot: shot('home', 'アプリのホーム') },
  ] },
];

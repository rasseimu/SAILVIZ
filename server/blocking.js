// server/blocking.js
// ブロック(017)で隠すときに、各ルートが使う入口。api.js が ctx.getBlocked() に、その主体がブロックした人の userId の Set
// (リクエストごとに 1 回だけ引く。未ログイン・共有ログインの主体・blocks が無いサーバは空)を載せる。
// ctx.getBlocked が無い(ルートを単体で呼ぶテストなど)ときは、何も隠さない(空の Set)。
export const blockedOf = (ctx) => (typeof ctx.getBlocked === 'function' ? ctx.getBlocked() : new Set());

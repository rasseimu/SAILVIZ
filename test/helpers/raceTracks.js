// test/helpers/raceTracks.js — レースのテスト用の合成航跡(座標は架空)。
export const M_PER_DEG = 111_320;

// 一定の速さ(m/s)で進み、区間ごとに一定の割合(°/秒。正が右回り)で方位を変える航跡を 1 秒おきに作る。始めは東向き。
// legs: [{ secs, rate? }]。戻り値は [{ t, lat, lon }](t は t0 から 1 秒ずつ)。
export function path(legs, { t0 = 0, lat = 35, lon = 139, speed = 5, heading = 90 } = {}) {
  const out = [{ t: t0, lat, lon }];
  let t = t0; let la = lat; let lo = lon; let h = heading;
  for (const { secs, rate = 0 } of legs) {
    for (let i = 0; i < secs; i++) {
      const mid = ((h + rate / 2) * Math.PI) / 180; // この 1 秒の弦の向き
      la += (speed * Math.cos(mid)) / M_PER_DEG;
      lo += (speed * Math.sin(mid)) / (M_PER_DEG * Math.cos((la * Math.PI) / 180));
      h += rate; t += 1000;
      out.push({ t, lat: la, lon: lo });
    }
  }
  return out;
}

// secs 秒で turns 回転(dir: 1 = 右回り、-1 = 左回り)する区間。
export const circle = (secs, turns = 1, dir = 1) => ({ secs, rate: (dir * 360 * turns) / secs });

// 緯度経度を小数 7 桁に丸める(CSV に書いても変わらない値にする)。
export const round7 = (pts) => pts.map((p) => ({ ...p, lat: Number(p.lat.toFixed(7)), lon: Number(p.lon.toFixed(7)) }));

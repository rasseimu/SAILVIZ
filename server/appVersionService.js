// server/appVersionService.js
// アプリ(Sailviz Field)の「更新が必須の版」を決める。公開されたどの版も、公開を確認して graceMs たったら必須になる。
// 公開中の版は Apple の公開情報(iTunes Lookup)で調べる。公開直後は、端末によってまだ古い版しか見えないことがあるので待つ。
// 確認した版と時刻はファイルに残す(本番のマシンは休止・再起動するため)。
// 調べられないとき・ストアに無いとき・off のときは、何も必須にしない側に倒す(利用者を締め出さない)。
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export const APP_STORE_ID = 6849388307;
export const LOOKUP_URL = `https://itunes.apple.com/lookup?id=${APP_STORE_ID}&country=jp`;
const HOUR = 3600_000;
const VERSION_RE = /^\d{1,6}(\.\d{1,6}){0,3}$/;
const KEEP = 20;

export const isVersion = (v) => typeof v === 'string' && VERSION_RE.test(v);

// 版の比較(1.10.0 > 1.9.9、1.2 = 1.2.0)。
export function compareVersions(a, b) {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

// Lookup の応答 → { version, minOs } | null(ストアに無い)。形が違えば throw(調べられなかった扱い)。
export function parseLookup(body) {
  if (!body || !Array.isArray(body.results)) throw new Error('bad_lookup');
  if (!body.results.length) return null;
  const app = body.results.find((r) => r?.trackId === APP_STORE_ID);
  if (!app || !isVersion(app.version)) throw new Error('bad_lookup');
  return { version: app.version, minOs: isVersion(app.minimumOsVersion) ? app.minimumOsVersion : null };
}

// 必須の版: 公開を確認して graceMs たった版のうち、いちばん新しいもの。無ければ null。
export function requiredVersion(seen, now, graceMs) {
  return seen.filter((s) => now - s.at >= graceMs)
    .reduce((max, s) => (max === null || compareVersions(s.version, max) > 0 ? s.version : max), null);
}

const emptyState = () => ({ available: false, minOs: null, seen: [] });
function normalizeState(s) {
  if (!s || !Array.isArray(s.seen)) return emptyState();
  return {
    available: s.available === true,
    minOs: isVersion(s.minOs) ? s.minOs : null,
    seen: s.seen.filter((e) => isVersion(e?.version) && Number.isFinite(e.at)).map(({ version, at }) => ({ version, at })),
  };
}

export function createAppVersionService({
  file, enabled = true, fetch: doFetch = globalThis.fetch, now = Date.now,
  graceMs = 24 * HOUR, refreshMs = HOUR, retryMs = HOUR / 6, timeoutMs = 10_000, log = console.warn,
}) {
  let state = null;
  let nextAt = 0;
  let running = null;

  async function load() {
    if (state) return;
    let loaded;
    try { loaded = normalizeState(JSON.parse(await readFile(file, 'utf8'))); } catch { loaded = emptyState(); }
    state ??= loaded;
  }

  async function save() {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify(state), 'utf8');
    await rename(`${file}.tmp`, file);
  }

  async function lookup() {
    const r = await doFetch(LOOKUP_URL, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) { await r.body?.cancel(); throw new Error(`status ${r.status}`); }
    return parseLookup(await r.json());
  }

  async function refresh() {
    try {
      const found = await lookup();
      const before = JSON.stringify(state);
      let { seen } = state;
      if (found && !seen.some((s) => compareVersions(s.version, found.version) === 0)) {
        seen = [...seen, { version: found.version, at: now() }]
          .sort((a, b) => compareVersions(a.version, b.version)).slice(-KEEP);
      }
      state = { available: !!found, minOs: found?.minOs ?? null, seen };
      nextAt = now() + refreshMs;
      if (JSON.stringify(state) !== before) await save();
    } catch (e) {
      nextAt = now() + retryMs;
      log(`[warn] App Store の公開中の版を確認できませんでした: ${e?.name ?? 'Error'}`);
    }
  }

  return {
    // 今わかっている内容をすぐ返す。古くなっていれば、応答を待たせずに裏で調べ直す。
    async get() {
      if (!enabled) return { required: null, minOs: null };
      await load();
      if (!running && now() >= nextAt) running = refresh().finally(() => { running = null; });
      return { required: state.available ? requiredVersion(state.seen, now(), graceMs) : null, minOs: state.minOs };
    },
    // 裏の確認が終わるのを待つ(テスト用)。
    settled: () => running ?? Promise.resolve(),
  };
}

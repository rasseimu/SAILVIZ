// server/domain/driveBackup.js
// 部の Drive の共有フォルダの読み方(純関数)。フォルダは「<年>練習 / 12/20(日)」。
// 日付フォルダは部員が手で作るので、「9/19」「12/5(土)」「9 3（木）」のような揺れを同じ日として読む。
const DOW = ['日', '月', '火', '水', '木', '金', '土'];

// 'YYYY-MM-DD' → { year: '2026練習', day: '12/20(日)', month, date }
export function backupFolderNames(practiceDate) {
  const [y, m, d] = practiceDate.split('-').map(Number);
  return { year: `${y}練習`, day: `${m}/${d}(${DOW[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`, month: m, date: d };
}

// フォルダ名がその練習日のものか。
export function isDayFolder(name, practiceDate) {
  const { month, date } = backupFolderNames(practiceDate);
  const m = /^\s*(\d{1,2})\s*[/\s月.\-_]\s*(\d{1,2})(?!\d)/.exec(String(name).normalize('NFKC'));
  return !!m && Number(m[1]) === month && Number(m[2]) === date;
}

// 拡張子と、コピーで付く「(1)」を外した名前。
const stem = (name) => String(name).normalize('NFKC').trim().replace(/\.[A-Za-z0-9]{2,4}$/, '').replace(/\s*\(\d+\)$/, '').toLowerCase();

const DURATION_TOLERANCE_MS = 1500;
const PROCESSING_MS = 24 * 3600_000;

// フォルダの中に同じ動画があるか。アプリの動画は 720p に書き出し直したものなので、大きさではなく名前と長さで比べる
// (名前だけだと、別の人の端末の同じ番号の動画と取り違える)。
//   { kind: 'copied', fileId } サーバが前に写したもの / { kind: 'present' } 部員が入れたもの
//   { kind: 'unknown' } 同じ名前だが、Drive の処理中で長さがまだ分からない(次の回に見る) / { kind: 'missing' }
//   { kind: 'broken', fileId } 前の写しがあるが大きさが違う。サーバは Drive を消さないので、写し直すとファイルが増え続ける。人に任せる
export function findInFolder(files, video, nowMs) {
  const mine = files.filter((f) => f.videoId === video.id);
  const own = mine.find((f) => f.size === video.sizeBytes);
  if (own) return { kind: 'copied', fileId: own.id };
  const want = stem(video.originalName);
  const same = files.filter((f) => f.videoId !== video.id && stem(f.name) === want && (f.mimeType ?? '').startsWith('video/'));
  if (same.some((f) => f.durationMs != null && Math.abs(f.durationMs - video.durationS * 1000) <= DURATION_TOLERANCE_MS)) return { kind: 'present' };
  if (same.some((f) => f.durationMs == null && nowMs - f.createdMs < PROCESSING_MS)) return { kind: 'unknown' };
  return mine.length > 0 ? { kind: 'broken', fileId: mine[0].id } : { kind: 'missing' };
}

// 写しの名前。中身は mp4。
export const backupFileName = (originalName) => `${originalName.replace(/\.[A-Za-z0-9]{2,4}$/, '')}.mp4`;

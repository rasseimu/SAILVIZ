// test/helpers/videosDb.js — 全マイグレーションを当てた :memory: の DB と videosRepo。
import { fileURLToPath } from 'node:url';

export const skip = Number(process.versions.node.split('.')[0]) >= 24 ? undefined : 'node:sqlite(Node >=24)が要る';
const MIG_DIR = fileURLToPath(new URL('../../server/db/migrations/', import.meta.url));

export async function openVideos() {
  const { openDb } = await import('../../server/db/connection.js');
  const { migrate, loadMigrations } = await import('../../server/db/migrate.js');
  const { createVideosRepo } = await import('../../server/repos/videosRepo.js');
  const db = openDb(':memory:');
  migrate(db, loadMigrations(MIG_DIR), 1);
  return { db, videos: createVideosRepo({ db }) };
}

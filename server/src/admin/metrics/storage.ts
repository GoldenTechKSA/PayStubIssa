import fs from 'node:fs';
import path from 'node:path';

/** The two filesystem questions the Operations page asks, injectable so a test needs no real disk. */
export interface StorageProbe {
  /** Size in bytes of a file, or null when it does not exist. May throw. */
  fileSize(file: string): number | null;
  /** Blocks on the volume and blocks available to this process. May throw, or not exist on the platform. */
  statfs(dir: string): { blocks: number; bavail: number };
}

export const realProbe: StorageProbe = {
  fileSize: file => {
    try {
      return fs.statSync(file).size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  },
  statfs: dir => {
    const s = fs.statfsSync(dir);
    return { blocks: Number(s.blocks), bavail: Number(s.bavail) };
  },
};

/**
 * Database size (file plus its -wal file when present) and the share of the volume in use. Each is null for an
 * in-memory database, or when the probe throws or the volume reports no blocks: never a guess. The path is the
 * configured database path only, never anything from a request.
 */
export function storageStats(databasePath: string | undefined, probe: StorageProbe = realProbe): { databaseBytes: number | null; diskUsedShare: number | null } {
  if (!databasePath || databasePath === ':memory:') return { databaseBytes: null, diskUsedShare: null };
  let databaseBytes: number | null = null;
  try {
    const main = probe.fileSize(databasePath);
    if (main !== null) databaseBytes = main + (probe.fileSize(`${databasePath}-wal`) ?? 0);
  } catch {
    databaseBytes = null;
  }
  let diskUsedShare: number | null = null;
  try {
    const { blocks, bavail } = probe.statfs(path.dirname(databasePath));
    if (blocks > 0 && Number.isFinite(blocks) && Number.isFinite(bavail)) diskUsedShare = (blocks - bavail) / blocks;
  } catch {
    diskUsedShare = null;
  }
  return { databaseBytes, diskUsedShare };
}

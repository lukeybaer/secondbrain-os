// backups.ts
// The app's read and restore side of SecondBrain backups.
//
// One owner writes backups: the SecondBrain-DailyBackup scheduled task
// (scripts/backup.bat -> scripts/backup-cli.ts). It alone creates snapshots,
// writes backups/manifest.json, uploads to S3 and applies retention. This file
// lists and browses snapshots, restores from a local copy, and asks that task
// to run now. In Nov 2026 a second writer here dropped snapshots from the
// manifest; a core test ("only the backup task writes the backup manifest",
// scripts/__tests__/core.test.js) keeps manifest writes out of every other file.

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { app } from 'electron';
import Database from 'better-sqlite3';

const execFileAsync = promisify(execFile);

// ── Types ────────────────────────────────────────────────────────────────────

export type BackupTier =
  | 'daily'
  | 'tri-daily'
  | 'weekly'
  | 'monthly'
  | 'quarterly'
  | 'yearly'
  | 'pre-restore';

export interface SnapshotMeta {
  id: string; // compact ISO slug: 20261127T080002_919
  timestamp: string; // Full ISO string
  tier: BackupTier;
  fileCount: number;
  dataBytes: number;
  durationMs: number;
  note?: string;
}

export interface BackupManifest {
  version: 1;
  snapshots: SnapshotMeta[];
}

export const BACKUP_TASK_NAME = 'SecondBrain-DailyBackup';
const PRE_RESTORE_PREFIX = '_pre-restore-';
const TEST_RESTORE_PREFIX = '_test-restore-';

// ── Paths ────────────────────────────────────────────────────────────────────

function userDataDir(): string {
  return app.getPath('userData');
}

function backupsRoot(): string {
  return path.join(userDataDir(), 'backups');
}

function dataDir(): string {
  return path.join(userDataDir(), 'data');
}

function configPath(): string {
  return path.join(userDataDir(), 'config.json');
}

function manifestPath(): string {
  return path.join(backupsRoot(), 'manifest.json');
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// Local snapshot copies live where backup-cli writes them: backups/ unless
// backups/snapshots-location.json names another disk ({"snapshotsDir": "D:/..."}).
// Same rule as scripts/backup-cli.ts: no location file means copies sit beside
// the manifest; a location file that cannot be used is a loud failure, never a
// silent fallback to C: (an 83 GB pre-restore copy would not fit there).
function snapshotsRoot(): string {
  const locationFile = path.join(backupsRoot(), 'snapshots-location.json');
  if (!fs.existsSync(locationFile)) return backupsRoot();
  const dir = JSON.parse(stripBom(fs.readFileSync(locationFile, 'utf-8')))?.snapshotsDir;
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) {
    throw new Error(`${locationFile} must name an absolute snapshotsDir`);
  }
  return path.resolve(dir);
}

function snapshotDir(id: string): string {
  return path.join(snapshotsRoot(), id);
}

// ── Manifest (read only) ─────────────────────────────────────────────────────

function loadManifest(): BackupManifest {
  try {
    return JSON.parse(stripBom(fs.readFileSync(manifestPath(), 'utf-8')));
  } catch {
    return { version: 1, snapshots: [] };
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

// Caches skipped when copying live data for a pre-restore safety copy.
const COPY_EXCLUDE_PATTERNS: RegExp[] = [
  /[\\/]whatsapp-web[\\/][^\\/]+[\\/]Default[\\/]Cache([\\/]|$)/i,
  /[\\/]whatsapp-web[\\/][^\\/]+[\\/]Default[\\/]Code Cache([\\/]|$)/i,
  /[\\/]whatsapp-web[\\/][^\\/]+[\\/]Default[\\/]GPUCache([\\/]|$)/i,
  /[\\/]whatsapp-web[\\/][^\\/]+[\\/]Default[\\/]Service Worker[\\/]CacheStorage([\\/]|$)/i,
  /[\\/]whatsapp-web[\\/][^\\/]+[\\/]Default[\\/]DawnCache([\\/]|$)/i,
  /[\\/]whatsapp-web[\\/][^\\/]+[\\/]ShaderCache([\\/]|$)/i,
  /[\\/]whatsapp-web[\\/][^\\/]+[\\/]GrShaderCache([\\/]|$)/i,
  /[\\/]studio[\\/]recordings([\\/]|$)/i,
  /[\\/]sms[\\/]raw([\\/]|$)/i,
];

function shouldExcludeFromBackup(fullPath: string): boolean {
  return COPY_EXCLUDE_PATTERNS.some((re) => re.test(fullPath));
}

/** Recursively copy a directory. Skips files locked by another process (EBUSY/EPERM). */
async function copyDir(src: string, dest: string): Promise<void> {
  if (shouldExcludeFromBackup(src)) return;
  await fsp.mkdir(dest, { recursive: true });
  const entries = await fsp.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (shouldExcludeFromBackup(s)) continue;
    if (entry.isDirectory()) {
      await copyDir(s, d);
    } else {
      try {
        await fsp.copyFile(s, d);
      } catch (err: any) {
        if (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') {
          console.warn(`[backup] Skipping locked file: ${s} (${err.code})`);
        } else {
          throw err;
        }
      }
    }
  }
}

async function rmDir(dir: string): Promise<void> {
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}

/** ISO timestamp -> compact slug (includes ms for uniqueness). */
function toSlug(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.(\d{3})Z$/, '_$1');
}

// ── Run a backup now (the scheduled task is the one producer) ───────────────

/**
 * Starts the SecondBrain-DailyBackup task now. The run takes a while; its
 * snapshot appears in the list when backup-cli finishes and records it.
 */
export async function runBackupNow(): Promise<{ started: true; task: string }> {
  await execFileAsync('schtasks', ['/run', '/tn', BACKUP_TASK_NAME], {
    windowsHide: true,
    timeout: 30_000,
  });
  return { started: true, task: BACKUP_TASK_NAME };
}

// ── Browse ───────────────────────────────────────────────────────────────────

/** List all snapshots, newest first. */
export function listSnapshots(): SnapshotMeta[] {
  const manifest = loadManifest();
  return [...manifest.snapshots].sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

/** Get a single snapshot's metadata. */
export function getSnapshot(id: string): SnapshotMeta | null {
  const manifest = loadManifest();
  return manifest.snapshots.find((s) => s.id === id) ?? null;
}

/** Browse the file tree of a local snapshot copy. Returns entries of one folder. */
export async function inspectSnapshot(
  id: string,
  subPath?: string,
): Promise<{
  files: { name: string; isDir: boolean; size: number }[];
} | null> {
  const base = path.join(snapshotDir(id), 'data', subPath ?? '');
  if (!fs.existsSync(base)) return null;

  const entries = await fsp.readdir(base, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const full = path.join(base, entry.name);
      const stat = await fsp.stat(full);
      return { name: entry.name, isDir: entry.isDirectory(), size: stat.size };
    }),
  );
  return { files };
}

/** Read a specific file from a local snapshot copy. */
export async function readSnapshotFile(id: string, relativePath: string): Promise<string | null> {
  const filePath = path.join(snapshotDir(id), 'data', relativePath);
  if (!fs.existsSync(filePath)) return null;
  return fsp.readFile(filePath, 'utf-8');
}

/** Query a local snapshot copy's SQLite database. */
export function querySnapshotDb(id: string, sql: string): unknown[] | null {
  const dbPath = path.join(snapshotDir(id), 'data', 'secondbrain.db');
  if (!fs.existsSync(dbPath)) return null;
  try {
    const db = new Database(dbPath, { readonly: true });
    const rows = db.prepare(sql).all();
    db.close();
    return rows;
  } catch (e: any) {
    throw new Error(`Query failed on snapshot ${id}: ${e.message}`);
  }
}

// ── Restore ──────────────────────────────────────────────────────────────────

/**
 * Test-restore: copies a local snapshot to backups/_test-restore-<id> for
 * inspection. Does not touch live data. backup-cli removes these each run.
 */
export async function testRestore(snapshotId: string): Promise<string> {
  const src = snapshotDir(snapshotId);
  if (!fs.existsSync(src)) throw new Error(`Snapshot ${snapshotId} has no local copy`);

  const tempDir = path.join(backupsRoot(), `${TEST_RESTORE_PREFIX}${snapshotId}`);
  if (fs.existsSync(tempDir)) await rmDir(tempDir);
  await copyDir(path.join(src, 'data'), path.join(tempDir, 'data'));
  if (fs.existsSync(path.join(src, 'config.json'))) {
    await fsp.copyFile(path.join(src, 'config.json'), path.join(tempDir, 'config.json'));
  }
  return tempDir;
}

/** Pre-restore safety copies, newest first. They are plain folders, never manifest entries. */
function preRestoreIds(): string[] {
  const root = snapshotsRoot();
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith(PRE_RESTORE_PREFIX))
    .map((e) => e.name)
    .sort()
    .reverse();
}

/**
 * Copies live data and config to <snapshots>/_pre-restore-<slug>. Keeps at
 * most one older safety copy beside the new one so the disk holds two at most.
 * backup-cli's local cap only touches timestamp-named folders, never these.
 */
async function savePreRestoreCopy(): Promise<string> {
  const id = `${PRE_RESTORE_PREFIX}${toSlug(new Date())}`;
  const dest = path.join(snapshotsRoot(), id);
  await fsp.mkdir(dest, { recursive: true });
  const liveData = dataDir();
  if (fs.existsSync(liveData)) await copyDir(liveData, path.join(dest, 'data'));

  // Consistent point-in-time copy of the open SQLite database.
  const dbPath = path.join(liveData, 'secondbrain.db');
  if (fs.existsSync(dbPath)) {
    const copyDb = path.join(dest, 'data', 'secondbrain.db');
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(copyDb + suffix, { force: true });
    const srcDb = new Database(dbPath, { readonly: true });
    try {
      await srcDb.backup(copyDb);
    } finally {
      srcDb.close();
    }
  }
  if (fs.existsSync(configPath())) {
    await fsp.copyFile(configPath(), path.join(dest, 'config.json'));
  }
  // Prune only once the new copy is whole: keep it and the one before it.
  for (const old of preRestoreIds().slice(2)) await rmDir(path.join(snapshotsRoot(), old));
  return id;
}

async function replaceLiveState(srcDir: string): Promise<void> {
  const liveData = dataDir();
  const srcData = path.join(srcDir, 'data');
  if (fs.existsSync(liveData)) await rmDir(liveData);
  if (fs.existsSync(srcData)) await copyDir(srcData, liveData);
  const srcConfig = path.join(srcDir, 'config.json');
  if (fs.existsSync(srcConfig)) await fsp.copyFile(srcConfig, configPath());
}

/**
 * Commit-restore: saves a pre-restore safety copy of the current state, then
 * replaces live data with the chosen local snapshot. Returns the safety copy
 * id so Roll Forward can undo the restore.
 */
export async function commitRestore(snapshotId: string): Promise<{ preRestoreId: string }> {
  const src = snapshotDir(snapshotId);
  if (!fs.existsSync(src)) throw new Error(`Snapshot ${snapshotId} has no local copy`);
  const preRestoreId = await savePreRestoreCopy();
  await replaceLiveState(src);
  return { preRestoreId };
}

/** Roll forward: undo the last commitRestore from the newest safety copy. */
export async function rollForward(): Promise<{ restoredFromId: string }> {
  const target = preRestoreIds()[0];
  if (!target) throw new Error('No pre-restore safety copy found - nothing to roll forward to');
  await replaceLiveState(path.join(snapshotsRoot(), target));
  return { restoredFromId: target };
}

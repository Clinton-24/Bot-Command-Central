/**
 * Periodic / on-demand PostgreSQL logical backups.
 * Writes .sql dumps to BACKUP_DIR (default: ./backups) so the owner can
 * download them to a local drive via Telegram or a tokenized HTTP link.
 *
 * Does not require the pg_dump binary — dumps via SQL queries for portability
 * on Render / Replit / any Node host.
 */

import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { pool } from "@workspace/db";
import { logger } from "./logger";

const DEFAULT_DIR = path.resolve(process.cwd(), "backups");
const MAX_KEEP = Math.max(1, parseInt(process.env.BACKUP_KEEP_COUNT ?? "14", 10) || 14);

export function getBackupDir(): string {
  return process.env.BACKUP_DIR?.trim() || DEFAULT_DIR;
}

/** Shared secret for download URLs. Falls back to a hash of DATABASE_URL. */
export function getBackupToken(): string {
  const explicit = process.env.BACKUP_DOWNLOAD_TOKEN?.trim();
  if (explicit) return explicit;
  const seed = process.env.DATABASE_URL || process.env.TELEGRAM_BOT_TOKEN || "crescent-backup";
  return crypto.createHash("sha256").update(`backup:${seed}`).digest("hex").slice(0, 32);
}

export interface BackupInfo {
  filename: string;
  path: string;
  sizeBytes: number;
  createdAt: Date;
}

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "NULL";
    return String(value);
  }
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (value instanceof Date) return `'${value.toISOString().replace(/'/g, "''")}'`;
  if (typeof value === "object") {
    return `'${JSON.stringify(value).replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
  }
  const s = String(value);
  return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

async function listPublicTables(): Promise<string[]> {
  const res = await pool.query<{ tablename: string }>(
    `SELECT tablename
     FROM pg_tables
     WHERE schemaname = 'public'
     ORDER BY tablename`,
  );
  return res.rows.map((r) => r.tablename);
}

async function dumpTable(table: string): Promise<string> {
  // Quote identifier safely
  const qTable = `"${table.replace(/"/g, '""')}"`;
  const res = await pool.query(`SELECT * FROM ${qTable}`);
  if (res.rows.length === 0) {
    return `-- TABLE ${table}: 0 rows\n`;
  }
  const cols = res.fields.map((f) => `"${f.name.replace(/"/g, '""')}"`);
  const colList = cols.join(", ");
  const lines: string[] = [`-- TABLE ${table}: ${res.rows.length} rows`, `TRUNCATE TABLE ${qTable} CASCADE;`];

  const batchSize = 100;
  for (let i = 0; i < res.rows.length; i += batchSize) {
    const chunk = res.rows.slice(i, i + batchSize);
    const values = chunk
      .map((row) => {
        const vals = res.fields.map((f) => sqlLiteral(row[f.name]));
        return `(${vals.join(", ")})`;
      })
      .join(",\n  ");
    lines.push(`INSERT INTO ${qTable} (${colList}) VALUES\n  ${values};`);
  }
  lines.push("");
  return lines.join("\n");
}

async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

async function pruneOldBackups(dir: string): Promise<void> {
  const entries = await fs.readdir(dir).catch(() => [] as string[]);
  const sqlFiles = entries.filter((n) => n.endsWith(".sql") && n.startsWith("crescent-"));
  const withStat: Array<{ name: string; mtime: number }> = [];
  for (const name of sqlFiles) {
    try {
      const st = await fs.stat(path.join(dir, name));
      withStat.push({ name, mtime: st.mtimeMs });
    } catch {
      /* skip */
    }
  }
  withStat.sort((a, b) => b.mtime - a.mtime);
  const toDelete = withStat.slice(MAX_KEEP);
  for (const f of toDelete) {
    try {
      await fs.unlink(path.join(dir, f.name));
      logger.info({ file: f.name }, "Pruned old backup");
    } catch (err) {
      logger.warn({ err, file: f.name }, "Failed to prune backup");
    }
  }
}

export async function createBackup(reason = "manual"): Promise<BackupInfo> {
  const dir = getBackupDir();
  await ensureDir(dir);

  const stamp = new Date()
    .toISOString()
    .replace(/[:.]/g, "-")
    .replace("T", "_")
    .replace(/Z$/, "Z");
  const filename = `crescent-${stamp}.sql`;
  const filePath = path.join(dir, filename);

  const tables = await listPublicTables();
  const header = [
    `-- Crescent PostgreSQL logical backup`,
    `-- Created: ${new Date().toISOString()}`,
    `-- Reason: ${reason}`,
    `-- Tables: ${tables.length}`,
    `-- Restore tip: psql "$DATABASE_URL" -f ${filename}`,
    ``,
    `BEGIN;`,
    ``,
  ].join("\n");

  const parts: string[] = [header];
  for (const table of tables) {
    try {
      parts.push(await dumpTable(table));
    } catch (err) {
      logger.error({ err, table }, "Failed to dump table");
      parts.push(`-- ERROR dumping table ${table}: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
  parts.push(`COMMIT;\n`);

  const content = parts.join("\n");
  await fs.writeFile(filePath, content, "utf8");
  await pruneOldBackups(dir);

  const st = await fs.stat(filePath);
  logger.info({ filename, sizeBytes: st.size, tables: tables.length, reason }, "Database backup created");

  return {
    filename,
    path: filePath,
    sizeBytes: st.size,
    createdAt: st.mtime,
  };
}

export async function listBackups(): Promise<BackupInfo[]> {
  const dir = getBackupDir();
  await ensureDir(dir);
  const entries = await fs.readdir(dir).catch(() => [] as string[]);
  const out: BackupInfo[] = [];
  for (const name of entries) {
    if (!name.endsWith(".sql") || !name.startsWith("crescent-")) continue;
    try {
      const full = path.join(dir, name);
      const st = await fs.stat(full);
      out.push({
        filename: name,
        path: full,
        sizeBytes: st.size,
        createdAt: st.mtime,
      });
    } catch {
      /* skip */
    }
  }
  out.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return out;
}

/** Resolve a backup filename safely (no path traversal). */
export function resolveBackupFile(filename: string): string | null {
  if (!filename || filename.includes("..") || filename.includes("/") || filename.includes("\\")) {
    return null;
  }
  if (!filename.endsWith(".sql") || !filename.startsWith("crescent-")) return null;
  return path.join(getBackupDir(), filename);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function buildDownloadUrl(filename: string): string | null {
  const base = process.env.RENDER_EXTERNAL_URL?.replace(/\/$/, "") || process.env.PUBLIC_BASE_URL?.replace(/\/$/, "");
  if (!base) return null;
  const token = getBackupToken();
  return `${base}/backups/download?token=${encodeURIComponent(token)}&file=${encodeURIComponent(filename)}`;
}

let schedulerStarted = false;

/**
 * Daily backup at 03:00 Africa/Nairobi (same style as other Crescent schedulers).
 */
export function startBackupScheduler(onComplete?: (info: BackupInfo) => void | Promise<void>): void {
  if (schedulerStarted) return;
  schedulerStarted = true;

  const scheduleNext = (): void => {
    const delay = msUntilNextNairobiTime(3, 0);
    setTimeout(async () => {
      try {
        const info = await createBackup("scheduled-daily");
        if (onComplete) await onComplete(info);
      } catch (err) {
        logger.error({ err }, "Scheduled database backup failed");
      }
      scheduleNext();
    }, delay);
    logger.info({ nextInMs: delay, hour: 3, tz: "Africa/Nairobi" }, "Database backup scheduler started");
  };
  scheduleNext();
}

function nairobiParts(date = new Date()): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "0";
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second"),
  };
}

function msUntilNextNairobiTime(hour: number, minute = 0): number {
  const now = new Date();
  const p = nairobiParts(now);
  const y = Number(p.year);
  const mo = Number(p.month);
  const d = Number(p.day);
  const h = Number(p.hour);
  const mi = Number(p.minute);
  const s = Number(p.second);
  const nowNairobiAsUtc = Date.UTC(y, mo - 1, d, h, mi, s);
  let targetNairobiAsUtc = Date.UTC(y, mo - 1, d, hour, minute, 0);
  if (targetNairobiAsUtc <= nowNairobiAsUtc) targetNairobiAsUtc += 24 * 60 * 60 * 1000;
  return targetNairobiAsUtc - nowNairobiAsUtc;
}

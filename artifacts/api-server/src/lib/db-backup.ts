/**
 * PostgreSQL logical backups (full + incremental).
 *
 * Storage: BACKUP_DIR (default ./backups) — set this to the folder you want.
 * Incremental: only rows newer than the last backup watermark are written.
 * State file: <BACKUP_DIR>/backup-state.json tracks per-table cursors.
 */

import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { pool } from "@workspace/db";
import { logger } from "./logger";

const DEFAULT_DIR = path.resolve(process.cwd(), "backups");
const MAX_KEEP = Math.max(1, parseInt(process.env.BACKUP_KEEP_COUNT ?? "30", 10) || 30);
const STATE_FILE = "backup-state.json";

/** Timestamp-like columns we use for incremental filtering (first match wins). */
const TIME_COLUMNS = [
  "updated_at",
  "created_at",
  "last_seen_at",
  "approved_at",
  "blocked_at",
  "sent_at",
  "fire_at",
  "expires_at",
];

export type BackupMode = "incremental" | "full";

export interface BackupInfo {
  filename: string;
  path: string;
  sizeBytes: number;
  createdAt: Date;
  mode: BackupMode;
  tablesDumped: number;
  rowsDumped: number;
  tablesSkipped: number;
  /** True when incremental found nothing new */
  empty: boolean;
}

interface TableState {
  /** ISO timestamp of last backed-up max(time column) */
  since?: string;
  /** Max numeric primary key seen (fallback when no time column) */
  maxId?: number;
  timeColumn?: string;
  idColumn?: string;
}

interface BackupState {
  version: 1;
  lastFullAt?: string;
  lastIncrementalAt?: string;
  tables: Record<string, TableState>;
}

export function getBackupDir(): string {
  return process.env.BACKUP_DIR?.trim() || DEFAULT_DIR;
}

export function getBackupToken(): string {
  const explicit = process.env.BACKUP_DOWNLOAD_TOKEN?.trim();
  if (explicit) return explicit;
  const seed = process.env.DATABASE_URL || process.env.TELEGRAM_BOT_TOKEN || "crescent-backup";
  return crypto.createHash("sha256").update(`backup:${seed}`).digest("hex").slice(0, 32);
}

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "NULL";
    return String(value);
  }
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (value instanceof Date) return `'${value.toISOString().replace(/'/g, "''")}'`;
  if (Buffer.isBuffer(value)) return `'\\x${value.toString("hex")}'`;
  if (typeof value === "object") {
    return `'${JSON.stringify(value).replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
  }
  const s = String(value);
  return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

function qIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

async function loadState(dir: string): Promise<BackupState> {
  try {
    const raw = await fs.readFile(path.join(dir, STATE_FILE), "utf8");
    const parsed = JSON.parse(raw) as BackupState;
    if (parsed && parsed.version === 1 && parsed.tables) return parsed;
  } catch {
    /* first run */
  }
  return { version: 1, tables: {} };
}

async function saveState(dir: string, state: BackupState): Promise<void> {
  await fs.writeFile(path.join(dir, STATE_FILE), JSON.stringify(state, null, 2), "utf8");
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

async function getTableColumns(table: string): Promise<string[]> {
  const res = await pool.query<{ column_name: string }>(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1
     ORDER BY ordinal_position`,
    [table],
  );
  return res.rows.map((r) => r.column_name);
}

function pickTimeColumn(columns: string[]): string | undefined {
  const lower = new Map(columns.map((c) => [c.toLowerCase(), c]));
  for (const cand of TIME_COLUMNS) {
    const hit = lower.get(cand);
    if (hit) return hit;
  }
  return undefined;
}

function pickIdColumn(columns: string[]): string | undefined {
  const lower = new Map(columns.map((c) => [c.toLowerCase(), c]));
  for (const cand of ["id", "user_id"]) {
    if (lower.has(cand)) return lower.get(cand);
  }
  return columns[0];
}

interface DumpResult {
  sql: string;
  rowCount: number;
  newState: TableState;
  skipped: boolean;
}

async function dumpTableIncremental(
  table: string,
  prev: TableState | undefined,
  mode: BackupMode,
): Promise<DumpResult> {
  const columns = await getTableColumns(table);
  if (columns.length === 0) {
    return {
      sql: `-- TABLE ${table}: no columns\n`,
      rowCount: 0,
      newState: prev ?? {},
      skipped: true,
    };
  }

  const timeCol = pickTimeColumn(columns);
  const idCol = pickIdColumn(columns);
  const qTable = qIdent(table);
  const colList = columns.map(qIdent).join(", ");

  let query = `SELECT * FROM ${qTable}`;
  const params: unknown[] = [];

  if (mode === "incremental" && prev) {
    if (timeCol && prev.since) {
      params.push(prev.since);
      query += ` WHERE ${qIdent(timeCol)} > $1::timestamptz`;
    } else if (idCol && typeof prev.maxId === "number") {
      params.push(prev.maxId);
      query += ` WHERE ${qIdent(idCol)} > $1`;
    }
  }

  // Prefer stable order for id tracking
  if (timeCol) query += ` ORDER BY ${qIdent(timeCol)} ASC`;
  else if (idCol) query += ` ORDER BY ${qIdent(idCol)} ASC`;

  const res = await pool.query(query, params);

  if (res.rows.length === 0) {
    return {
      sql: `-- TABLE ${table}: 0 new rows (already backed up)\n`,
      rowCount: 0,
      newState: prev ?? { timeColumn: timeCol, idColumn: idCol },
      skipped: true,
    };
  }

  const lines: string[] = [
    `-- TABLE ${table}: ${res.rows.length} ${mode === "full" ? "rows" : "new/changed rows"}`,
  ];

  if (mode === "full") {
    lines.push(`TRUNCATE TABLE ${qTable} CASCADE;`);
  }

  const batchSize = 100;
  for (let i = 0; i < res.rows.length; i += batchSize) {
    const chunk = res.rows.slice(i, i + batchSize);
    const values = chunk
      .map((row) => {
        const vals = res.fields.map((f) => sqlLiteral(row[f.name]));
        return `(${vals.join(", ")})`;
      })
      .join(",\n  ");

    if (mode === "full") {
      lines.push(`INSERT INTO ${qTable} (${colList}) VALUES\n  ${values};`);
    } else {
      // Incremental: upsert-friendly insert; skip exact duplicates on primary key when possible
      lines.push(
        `INSERT INTO ${qTable} (${colList}) VALUES\n  ${values}\nON CONFLICT DO NOTHING;`,
      );
    }
  }
  lines.push("");

  // Advance watermark
  const newState: TableState = {
    timeColumn: timeCol,
    idColumn: idCol,
  };

  if (timeCol) {
    let maxTs: Date | null = null;
    for (const row of res.rows) {
      const v = row[timeCol];
      if (v == null) continue;
      const d = v instanceof Date ? v : new Date(String(v));
      if (!Number.isNaN(d.getTime()) && (!maxTs || d > maxTs)) maxTs = d;
    }
    if (maxTs) newState.since = maxTs.toISOString();
    else if (prev?.since) newState.since = prev.since;
  }

  if (idCol) {
    let maxId = prev?.maxId ?? Number.NEGATIVE_INFINITY;
    for (const row of res.rows) {
      const v = Number(row[idCol]);
      if (Number.isFinite(v) && v > maxId) maxId = v;
    }
    if (Number.isFinite(maxId) && maxId !== Number.NEGATIVE_INFINITY) {
      newState.maxId = maxId;
    } else if (typeof prev?.maxId === "number") {
      newState.maxId = prev.maxId;
    }
  }

  return {
    sql: lines.join("\n"),
    rowCount: res.rows.length,
    newState,
    skipped: false,
  };
}

async function pruneOldBackups(dir: string): Promise<void> {
  const entries = await fs.readdir(dir).catch(() => [] as string[]);
  const sqlFiles = entries.filter(
    (n) => n.endsWith(".sql") && (n.startsWith("crescent-") || n.startsWith("crescent-inc-") || n.startsWith("crescent-full-")),
  );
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
  for (const f of withStat.slice(MAX_KEEP)) {
    try {
      await fs.unlink(path.join(dir, f.name));
      logger.info({ file: f.name }, "Pruned old backup");
    } catch (err) {
      logger.warn({ err, file: f.name }, "Failed to prune backup");
    }
  }
}

export async function createBackup(
  reason = "manual",
  mode: BackupMode = "incremental",
): Promise<BackupInfo> {
  const dir = getBackupDir();
  await ensureDir(dir);

  const state = await loadState(dir);
  // First-ever run with incremental → do a full baseline so watermarks are correct
  const effectiveMode: BackupMode =
    mode === "incremental" && Object.keys(state.tables).length === 0 ? "full" : mode;

  const stamp = new Date()
    .toISOString()
    .replace(/[:.]/g, "-")
    .replace("T", "_")
    .replace(/Z$/, "Z");
  const prefix = effectiveMode === "full" ? "crescent-full" : "crescent-inc";
  const filename = `${prefix}-${stamp}.sql`;
  const filePath = path.join(dir, filename);

  const tables = await listPublicTables();
  const header = [
    `-- Crescent PostgreSQL ${effectiveMode} backup`,
    `-- Created: ${new Date().toISOString()}`,
    `-- Reason: ${reason}`,
    `-- Mode: ${effectiveMode}${mode !== effectiveMode ? ` (requested ${mode}, first run baseline)` : ""}`,
    `-- Storage: ${dir}`,
    `-- Tables scanned: ${tables.length}`,
    `-- Restore tip: psql "$DATABASE_URL" -f ${filename}`,
    ``,
    `BEGIN;`,
    ``,
  ].join("\n");

  const parts: string[] = [header];
  let rowsDumped = 0;
  let tablesDumped = 0;
  let tablesSkipped = 0;
  const nextTables: Record<string, TableState> = { ...state.tables };

  for (const table of tables) {
    try {
      const result = await dumpTableIncremental(table, state.tables[table], effectiveMode);
      parts.push(result.sql);
      if (result.skipped) {
        tablesSkipped++;
      } else {
        tablesDumped++;
        rowsDumped += result.rowCount;
      }
      nextTables[table] = result.newState;
    } catch (err) {
      logger.error({ err, table }, "Failed to dump table");
      parts.push(
        `-- ERROR dumping table ${table}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  parts.push(`COMMIT;\n`);

  const empty = effectiveMode === "incremental" && rowsDumped === 0;
  const content = parts.join("\n");
  await fs.writeFile(filePath, content, "utf8");

  // Only advance watermarks when we successfully wrote the file
  const nowIso = new Date().toISOString();
  const newState: BackupState = {
    version: 1,
    tables: nextTables,
    lastFullAt: effectiveMode === "full" ? nowIso : state.lastFullAt,
    lastIncrementalAt: effectiveMode === "incremental" ? nowIso : state.lastIncrementalAt,
  };
  if (effectiveMode === "full") {
    newState.lastFullAt = nowIso;
    // After full, incremental cursor is current
    newState.lastIncrementalAt = nowIso;
  }
  await saveState(dir, newState);
  await pruneOldBackups(dir);

  const st = await fs.stat(filePath);
  logger.info(
    {
      filename,
      sizeBytes: st.size,
      mode: effectiveMode,
      rowsDumped,
      tablesDumped,
      tablesSkipped,
      reason,
      dir,
    },
    "Database backup created",
  );

  return {
    filename,
    path: filePath,
    sizeBytes: st.size,
    createdAt: st.mtime,
    mode: effectiveMode,
    tablesDumped,
    rowsDumped,
    tablesSkipped,
    empty,
  };
}

export async function listBackups(): Promise<BackupInfo[]> {
  const dir = getBackupDir();
  await ensureDir(dir);
  const entries = await fs.readdir(dir).catch(() => [] as string[]);
  const out: BackupInfo[] = [];
  for (const name of entries) {
    if (!name.endsWith(".sql")) continue;
    if (!name.startsWith("crescent-")) continue;
    try {
      const full = path.join(dir, name);
      const st = await fs.stat(full);
      const mode: BackupMode = name.includes("-full-") ? "full" : "incremental";
      out.push({
        filename: name,
        path: full,
        sizeBytes: st.size,
        createdAt: st.mtime,
        mode,
        tablesDumped: 0,
        rowsDumped: 0,
        tablesSkipped: 0,
        empty: false,
      });
    } catch {
      /* skip */
    }
  }
  out.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return out;
}

export async function getBackupStatus(): Promise<{
  dir: string;
  lastFullAt?: string;
  lastIncrementalAt?: string;
  tableCount: number;
}> {
  const dir = getBackupDir();
  await ensureDir(dir);
  const state = await loadState(dir);
  return {
    dir,
    lastFullAt: state.lastFullAt,
    lastIncrementalAt: state.lastIncrementalAt,
    tableCount: Object.keys(state.tables).length,
  };
}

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
  const base =
    process.env.RENDER_EXTERNAL_URL?.replace(/\/$/, "") ||
    process.env.PUBLIC_BASE_URL?.replace(/\/$/, "");
  if (!base) return null;
  const token = getBackupToken();
  return `${base}/backups/download?token=${encodeURIComponent(token)}&file=${encodeURIComponent(filename)}`;
}

let schedulerStarted = false;

export function startBackupScheduler(
  onComplete?: (info: BackupInfo) => void | Promise<void>,
): void {
  if (schedulerStarted) return;
  schedulerStarted = true;

  const scheduleNext = (): void => {
    const delay = msUntilNextNairobiTime(3, 0);
    setTimeout(async () => {
      try {
        const info = await createBackup("scheduled-daily", "incremental");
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

/** Tables we never wipe — identity, plans, payments config */
export const PURGE_PROTECTED_TABLES = new Set([
  "access",
  "users",
  "payment_settings",
  "tier_subscriptions",
  "invite_codes",
  "bot_announcements",
]);

export interface PurgeResult {
  truncated: string[];
  skipped: string[];
  errors: string[];
}

/**
 * Wipe operational data to free Neon storage while keeping:
 * - user registration / access / tiers / expiry
 * - subscription history
 * - payment wallet settings
 * - invite codes
 */
export async function selectiveDataPurge(): Promise<PurgeResult> {
  const tables = await listPublicTables();
  const truncated: string[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];

  for (const table of tables) {
    const key = table.toLowerCase();
    if (PURGE_PROTECTED_TABLES.has(key)) {
      skipped.push(table);
      continue;
    }
    if (key.startsWith("pg_") || key.includes("schema")) {
      skipped.push(table);
      continue;
    }
    try {
      await pool.query(`TRUNCATE TABLE ${qIdent(table)} RESTART IDENTITY CASCADE`);
      truncated.push(table);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      try {
        await pool.query(`DELETE FROM ${qIdent(table)}`);
        truncated.push(`${table} (delete)`);
      } catch (err2) {
        const msg2 = err2 instanceof Error ? err2.message : String(err2);
        errors.push(`${table}: ${msg2 || msg}`);
        logger.warn({ table, err: err2 }, "purge table failed");
      }
    }
  }

  return { truncated, skipped, errors };
}

/** Rough public schema size in bytes (Postgres). */
export async function estimatePublicDbSizeBytes(): Promise<number | null> {
  try {
    const r = await pool.query<{ bytes: string }>(
      `SELECT COALESCE(SUM(pg_total_relation_size(quote_ident(schemaname)||'.'||quote_ident(tablename))), 0)::text AS bytes
       FROM pg_tables WHERE schemaname = 'public'`,
    );
    return Number(r.rows[0]?.bytes ?? 0);
  } catch {
    return null;
  }
}

export function isStoragePressureError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("no space left") ||
    msg.includes("disk full") ||
    msg.includes("over quota") ||
    msg.includes("quota exceeded") ||
    (msg.includes("storage") && msg.includes("exceed")) ||
    msg.includes("53300")
  );
}

/**
 * Manual IV / vol overrides persisted in bot_kv (same store as GEX).
 */
import { pool } from "@workspace/db";
import { logger } from "../../../lib/logger";

export type VolManualState = {
  ivAtm: number | null;
  ivNear: number | null;
  ivFar: number | null;
  r: number;
  updatedAt: string | null;
  note?: string;
};

const KEY = "options_vol_manual";

function empty(): VolManualState {
  return { ivAtm: null, ivNear: null, ivFar: null, r: 0.05, updatedAt: null };
}

async function ensureKv(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bot_kv (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
  `);
}

export async function loadVolManual(): Promise<VolManualState> {
  try {
    await ensureKv();
    const r = await pool.query(`SELECT value FROM bot_kv WHERE key = $1 LIMIT 1`, [KEY]);
    const raw = r.rows[0]?.value as string | undefined;
    if (!raw) return empty();
    const j = JSON.parse(raw) as Partial<VolManualState>;
    return {
      ivAtm: j.ivAtm ?? null,
      ivNear: j.ivNear ?? null,
      ivFar: j.ivFar ?? null,
      r: typeof j.r === "number" ? j.r : 0.05,
      updatedAt: j.updatedAt ?? null,
      note: j.note,
    };
  } catch (err) {
    logger.warn({ err }, "loadVolManual failed");
    return empty();
  }
}

export async function saveVolManual(state: VolManualState): Promise<void> {
  await ensureKv();
  const payload = JSON.stringify({ ...state, updatedAt: new Date().toISOString() });
  await pool.query(
    `INSERT INTO bot_kv (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
    [KEY, payload],
  );
}

export function parseSetIvArgs(text: string): Partial<VolManualState> | { error: string } {
  const body = text.replace(/^\/setiv(@\w+)?/i, "").trim();
  if (!body) {
    return {
      error:
        "Usage:\n/setiv atm=18\n/setiv atm=18 near=20 far=16 r=5\n(values in %, r in %)\n/setiv clear=1",
    };
  }
  if (/clear=1/i.test(body)) {
    return { ivAtm: null, ivNear: null, ivFar: null, note: "cleared" };
  }
  const out: Partial<VolManualState> = {};
  for (const part of body.split(/[\s,]+/)) {
    const m = part.match(/^([a-zA-Z_]+)=([0-9]+(?:\.[0-9]+)?)$/);
    if (!m) continue;
    const k = m[1]!.toLowerCase();
    const v = Number(m[2]);
    if (!Number.isFinite(v)) continue;
    if (k === "atm" || k === "iv") out.ivAtm = v / 100;
    else if (k === "near") out.ivNear = v / 100;
    else if (k === "far") out.ivFar = v / 100;
    else if (k === "r" || k === "rate") out.r = v / 100;
  }
  if (Object.keys(out).length === 0) {
    return { error: "No valid keys. Example: /setiv atm=18 near=20 far=16" };
  }
  return out;
}

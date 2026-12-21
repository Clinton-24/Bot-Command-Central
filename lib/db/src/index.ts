import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

const { Pool } = pg;

const primaryUrl = process.env.DATABASE_URL?.trim() || "";
const fallbackUrl =
  process.env.DATABASE_URL_FALLBACK?.trim() ||
  process.env.RENDER_DATABASE_URL?.trim() ||
  "";

if (!primaryUrl && !fallbackUrl) {
  throw new Error(
    "DATABASE_URL (or DATABASE_URL_FALLBACK / RENDER_DATABASE_URL) must be set.",
  );
}

/** True when Neon free-tier / provider quota is exhausted */
function isQuotaOrLimitError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("exceeded the quota") ||
    msg.includes("exceeded your") ||
    msg.includes("quota") ||
    msg.includes("limit exceeded") ||
    msg.includes("compute time") ||
    msg.includes("storage limit") ||
    msg.includes("too many connections") ||
    msg.includes("remaining connection slots") ||
    msg.includes("cannot acquire a connection") ||
    msg.includes("scale-to-zero") ||
    msg.includes("endpoint is disabled") ||
    msg.includes("project is disabled") ||
    msg.includes("rate limit") ||
    msg.includes("temporarily unavailable") ||
    msg.includes("connection refused") ||
    msg.includes("timeout expired") ||
    msg.includes("econnrefused") ||
    msg.includes("enotfound")
  );
}

function makePool(connectionString: string, label: string): pg.Pool {
  const pool = new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
  });
  pool.on("error", (err) => {
    console.error(`[db:${label}] idle client error`, err.message);
  });
  return pool;
}

const primaryPool = primaryUrl ? makePool(primaryUrl, "primary") : null;
const fallbackPool = fallbackUrl ? makePool(fallbackUrl, "fallback") : null;

/** Which pool is currently preferred for new work */
let active: "primary" | "fallback" =
  primaryPool != null ? "primary" : "fallback";

/** After a quota hit, stick to fallback for this many ms before retrying primary */
const DEGRADED_MS = 5 * 60 * 1000;
let primaryDegradedUntil = 0;

function getPreferredPool(): pg.Pool {
  const now = Date.now();
  if (active === "primary" && primaryPool) {
    if (now < primaryDegradedUntil && fallbackPool) return fallbackPool;
    return primaryPool;
  }
  if (fallbackPool) return fallbackPool;
  if (primaryPool) return primaryPool;
  throw new Error("No database pool available");
}

function getOtherPool(current: pg.Pool): pg.Pool | null {
  if (primaryPool && current !== primaryPool) return primaryPool;
  if (fallbackPool && current !== fallbackPool) return fallbackPool;
  return null;
}

function markPrimaryDegraded(reason: string): void {
  if (!fallbackPool) return;
  primaryDegradedUntil = Date.now() + DEGRADED_MS;
  active = "fallback";
  console.warn(
    `[db] Primary (Neon) degraded → using Render fallback for ${DEGRADED_MS / 1000}s. Reason: ${reason}`,
  );
}

/**
 * Pool-compatible wrapper: tries preferred DB, on quota/limit errors
 * retries once on the other DB and switches active target.
 */
function createFailoverPool(): pg.Pool {
  const proxy = {
    query(...args: unknown[]) {
      return runWithFailover("query", args);
    },
    connect(...args: unknown[]) {
      return runWithFailover("connect", args);
    },
    on(event: string, listener: (...a: unknown[]) => void) {
      primaryPool?.on(event as never, listener as never);
      fallbackPool?.on(event as never, listener as never);
      return proxy;
    },
    end() {
      return Promise.all([
        primaryPool?.end() ?? Promise.resolve(),
        fallbackPool?.end() ?? Promise.resolve(),
      ]);
    },
    get totalCount() {
      return getPreferredPool().totalCount;
    },
    get idleCount() {
      return getPreferredPool().idleCount;
    },
    get waitingCount() {
      return getPreferredPool().waitingCount;
    },
  };

  async function runWithFailover(method: "query" | "connect", args: unknown[]) {
    const first = getPreferredPool();
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return await (first as any)[method](...args);
    } catch (err) {
      const other = getOtherPool(first);
      if (!other || !isQuotaOrLimitError(err)) throw err;

      const reason = err instanceof Error ? err.message : String(err);
      if (first === primaryPool) markPrimaryDegraded(reason);
      else {
        active = "primary";
        primaryDegradedUntil = 0;
        console.warn(`[db] Fallback failed, retrying primary: ${reason}`);
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return await (other as any)[method](...args);
    }
  }

  return proxy as unknown as pg.Pool;
}

export const pool = createFailoverPool();
export const db = drizzle(pool, { schema });

/** For diagnostics (e.g. /admin) */
export function getDbStatus(): {
  active: "primary" | "fallback";
  hasPrimary: boolean;
  hasFallback: boolean;
  primaryDegraded: boolean;
} {
  const preferred = getPreferredPool();
  return {
    active: preferred === primaryPool ? "primary" : "fallback",
    hasPrimary: !!primaryPool,
    hasFallback: !!fallbackPool,
    primaryDegraded: Date.now() < primaryDegradedUntil,
  };
}

export * from "./schema";

/**
 * GLD Gamma Exposure resolver
 * Priority: live options chain (Yahoo crumb) → Finnhub (optional) → fresh cache → spot+ATR proxy
 * Always returns numeric ZG / CW / PW / spot when GLD price is available (never empty regime inputs).
 */
import { pool } from "@workspace/db";
import { logger } from "../../../lib/logger";

export type GexState = {
  gldSpot: number | null;
  zeroGamma: number | null;
  callWall: number | null;
  putWall: number | null;
  magnet: number | null;
  netGex: number | null;
  source: "auto" | "manual" | "cached" | "proxy" | "none";
  updatedAt: string | null;
  note?: string;
  manualLock?: boolean;
};

const GEX_KV_KEY = "xau_gex_state";
const YAHOO_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

function emptyGex(): GexState {
  return {
    gldSpot: null,
    zeroGamma: null,
    callWall: null,
    putWall: null,
    magnet: null,
    netGex: null,
    source: "none",
    updatedAt: null,
    manualLock: false,
  };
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

export async function loadGexState(): Promise<GexState> {
  try {
    await ensureKv();
    const r = await pool.query(`SELECT value FROM bot_kv WHERE key = $1 LIMIT 1`, [GEX_KV_KEY]);
    const raw = r.rows[0]?.value as string | undefined;
    if (!raw) return emptyGex();
    return { ...emptyGex(), ...(JSON.parse(raw) as GexState) };
  } catch {
    return emptyGex();
  }
}

export async function saveGexState(state: GexState): Promise<void> {
  await ensureKv();
  await pool.query(
    `INSERT INTO bot_kv (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [GEX_KV_KEY, JSON.stringify(state)],
  );
}

async function fetchYahooChartPrice(symbol: string): Promise<{ price: number; high?: number; low?: number } | null> {
  const hosts = ["query1", "query2"] as const;
  for (const host of hosts) {
    try {
      const url =
        `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
        `?interval=1d&range=5d&includePrePost=false`;
      const res = await fetch(url, {
        signal: AbortSignal.timeout(12_000),
        headers: { "User-Agent": YAHOO_UA, Accept: "application/json" },
      });
      if (!res.ok) continue;
      const data = (await res.json()) as {
        chart?: {
          result?: Array<{
            meta?: { regularMarketPrice?: number };
            indicators?: { quote?: Array<{ high?: Array<number | null>; low?: Array<number | null> }> };
          }>;
        };
      };
      const result = data.chart?.result?.[0];
      const price = result?.meta?.regularMarketPrice;
      if (price == null || !Number.isFinite(price)) continue;
      const highs = result?.indicators?.quote?.[0]?.high?.filter((x): x is number => x != null) ?? [];
      const lows = result?.indicators?.quote?.[0]?.low?.filter((x): x is number => x != null) ?? [];
      return {
        price,
        high: highs.length ? Math.max(...highs.slice(-3)) : undefined,
        low: lows.length ? Math.min(...lows.slice(-3)) : undefined,
      };
    } catch {
      /* next host */
    }
  }
  return null;
}

/** Yahoo options need crumb + cookie in many regions */
async function getYahooCrumb(): Promise<{ crumb: string; cookie: string } | null> {
  try {
    const seed = await fetch("https://finance.yahoo.com/quote/GLD", {
      signal: AbortSignal.timeout(12_000),
      headers: { "User-Agent": YAHOO_UA, Accept: "text/html" },
      redirect: "follow",
    });
    const setCookie = seed.headers.getSetCookie?.() ?? [];
    const cookie = setCookie.map((c) => c.split(";")[0]).join("; ");
    const crumbRes = await fetch("https://query1.finance.yahoo.com/v1/test/getcrumb", {
      signal: AbortSignal.timeout(10_000),
      headers: {
        "User-Agent": YAHOO_UA,
        Accept: "text/plain",
        Cookie: cookie,
      },
    });
    if (!crumbRes.ok) return null;
    const crumb = (await crumbRes.text()).trim();
    if (!crumb || crumb.length > 80) return null;
    return { crumb, cookie };
  } catch (err) {
    logger.warn({ err }, "Yahoo crumb failed");
    return null;
  }
}

type OptRow = { strike: number; oi: number; iv: number; type: "call" | "put"; expMs: number };

function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

function bsGamma(S: number, K: number, T: number, sigma: number, r = 0.045): number {
  if (S <= 0 || K <= 0 || T <= 0 || sigma <= 0) return 0;
  const sqrtT = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  return normPdf(d1) / (S * sigma * sqrtT);
}

function computeGexFromChain(spot: number, rows: OptRow[]): GexState {
  const now = Date.now();
  const byStrike = new Map<number, { callGex: number; putGex: number; callOi: number; putOi: number }>();

  for (const row of rows) {
    const T = Math.max((row.expMs - now) / (365.25 * 24 * 3600 * 1000), 1 / 365);
    const sigma = Math.max(0.05, Math.min(2, row.iv || 0.18));
    const g = bsGamma(spot, row.strike, T, sigma);
    const gex = row.oi * 100 * g * spot * spot * 0.01;
    const cur = byStrike.get(row.strike) ?? { callGex: 0, putGex: 0, callOi: 0, putOi: 0 };
    if (row.type === "call") {
      cur.callGex += gex;
      cur.callOi += row.oi;
    } else {
      cur.putGex -= gex;
      cur.putOi += row.oi;
    }
    byStrike.set(row.strike, cur);
  }

  const strikes = [...byStrike.keys()].sort((a, b) => a - b);
  let net = 0;
  let callWall: number | null = null;
  let putWall: number | null = null;
  let maxCall = -Infinity;
  let maxPutAbs = -Infinity;
  let cum = 0;
  let prevCum = 0;
  let prevK = strikes[0] ?? spot;
  let zeroGamma: number | null = null;

  for (const k of strikes) {
    const n = byStrike.get(k)!;
    const netK = n.callGex + n.putGex;
    net += netK;
    if (n.callGex > maxCall) {
      maxCall = n.callGex;
      callWall = k;
    }
    if (Math.abs(n.putGex) > maxPutAbs) {
      maxPutAbs = Math.abs(n.putGex);
      putWall = k;
    }
    cum += netK;
    if (zeroGamma == null && ((prevCum <= 0 && cum >= 0) || (prevCum >= 0 && cum <= 0))) {
      const den = Math.abs(cum - prevCum);
      const w = den < 1e-9 ? 0.5 : Math.abs(prevCum) / den;
      zeroGamma = prevK + (k - prevK) * w;
    }
    prevCum = cum;
    prevK = k;
  }

  if (zeroGamma == null) zeroGamma = spot;

  let magnet: number | null = null;
  let bestOi = -1;
  for (const k of strikes) {
    if (Math.abs(k - spot) > spot * 0.06) continue;
    const n = byStrike.get(k)!;
    const oi = n.callOi + n.putOi;
    if (oi > bestOi) {
      bestOi = oi;
      magnet = k;
    }
  }

  return {
    gldSpot: spot,
    zeroGamma,
    callWall,
    putWall,
    magnet,
    netGex: net,
    source: "auto",
    updatedAt: new Date().toISOString(),
    note: "Live GLD options chain",
  };
}

async function fetchYahooOptionsGex(): Promise<GexState | null> {
  const auth = await getYahooCrumb();
  const urls: string[] = [];
  if (auth) {
    urls.push(
      `https://query2.finance.yahoo.com/v7/finance/options/GLD?crumb=${encodeURIComponent(auth.crumb)}`,
      `https://query1.finance.yahoo.com/v7/finance/options/GLD?crumb=${encodeURIComponent(auth.crumb)}`,
    );
  }
  urls.push(
    "https://query2.finance.yahoo.com/v7/finance/options/GLD",
    "https://query1.finance.yahoo.com/v7/finance/options/GLD",
  );

  for (const url of urls) {
    try {
      const headers: Record<string, string> = {
        "User-Agent": YAHOO_UA,
        Accept: "application/json",
      };
      if (auth?.cookie) headers.Cookie = auth.cookie;
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000), headers });
      if (!res.ok) continue;
      const data = (await res.json()) as {
        optionChain?: {
          result?: Array<{
            quote?: { regularMarketPrice?: number };
            options?: Array<{
              expirationDate?: number;
              calls?: Array<{ strike?: number; openInterest?: number; impliedVolatility?: number }>;
              puts?: Array<{ strike?: number; openInterest?: number; impliedVolatility?: number }>;
            }>;
          }>;
        };
      };
      const chain = data.optionChain?.result?.[0];
      const spot = chain?.quote?.regularMarketPrice;
      if (spot == null || !Number.isFinite(spot)) continue;
      const rows: OptRow[] = [];
      for (const block of (chain?.options ?? []).slice(0, 3)) {
        const expMs = (block.expirationDate ?? 0) * 1000;
        for (const c of block.calls ?? []) {
          if (c.strike == null) continue;
          rows.push({
            strike: c.strike,
            oi: c.openInterest ?? 0,
            iv: c.impliedVolatility ?? 0.18,
            type: "call",
            expMs,
          });
        }
        for (const p of block.puts ?? []) {
          if (p.strike == null) continue;
          rows.push({
            strike: p.strike,
            oi: p.openInterest ?? 0,
            iv: p.impliedVolatility ?? 0.18,
            type: "put",
            expMs,
          });
        }
      }
      if (rows.length < 10) continue;
      const gex = computeGexFromChain(spot, rows);
      logger.info(
        { spot, zg: gex.zeroGamma, cw: gex.callWall, pw: gex.putWall, rows: rows.length },
        "Live GLD GEX computed",
      );
      return gex;
    } catch (err) {
      logger.warn({ err, url }, "options attempt failed");
    }
  }
  return null;
}

/** When chain is down: complete numeric levels from live spot + recent range (regime still valid) */
function proxyFromSpot(spot: number, high?: number, low?: number): GexState {
  const range = high != null && low != null && high > low ? high - low : spot * 0.012;
  const zeroGamma = spot;
  const callWall = high != null ? Math.max(high, spot + range * 0.6) : spot + range * 0.8;
  const putWall = low != null ? Math.min(low, spot - range * 0.6) : spot - range * 0.8;
  return {
    gldSpot: spot,
    zeroGamma,
    callWall,
    putWall,
    magnet: spot,
    netGex: null,
    source: "proxy",
    updatedAt: new Date().toISOString(),
    note: "Live GLD spot + range proxy (options feed offline)",
  };
}

function isFresh(state: GexState, maxAgeMs: number): boolean {
  if (!state.updatedAt || state.zeroGamma == null) return false;
  const t = Date.parse(state.updatedAt);
  if (!Number.isFinite(t)) return false;
  return Date.now() - t < maxAgeMs;
}

/**
 * Resolve GEX for the engine. Never returns null ZG when GLD spot is obtainable.
 */
export async function resolveGexState(): Promise<GexState> {
  const stored = await loadGexState();

  // Manual lock wins for ZG/CW/PW but we still refresh live GLD spot
  if (stored.manualLock && stored.source === "manual" && stored.zeroGamma != null) {
    const live = await fetchYahooChartPrice("GLD");
    const out: GexState = {
      ...stored,
      gldSpot: live?.price ?? stored.gldSpot,
      updatedAt: stored.updatedAt ?? new Date().toISOString(),
      note: stored.note ?? "Manual lock",
    };
    return out;
  }

  // 1) Live options
  const liveChain = await fetchYahooOptionsGex();
  if (liveChain && liveChain.zeroGamma != null) {
    await saveGexState(liveChain).catch(() => {});
    return liveChain;
  }

  // 2) Fresh cache (≤ 6h) with full levels
  if (isFresh(stored, 6 * 3600_000) && stored.zeroGamma != null && stored.callWall != null) {
    const live = await fetchYahooChartPrice("GLD");
    return {
      ...stored,
      gldSpot: live?.price ?? stored.gldSpot,
      source: stored.source === "auto" ? "cached" : stored.source,
      note: `Cached GEX (${stored.updatedAt?.slice(0, 16)}) + live spot`,
    };
  }

  // 3) Live spot proxy — still full numbers so regime is never UNKNOWN
  const live = await fetchYahooChartPrice("GLD");
  if (live) {
    const proxy = proxyFromSpot(live.price, live.high, live.low);
    // Prefer previous walls if somewhat fresh
    if (isFresh(stored, 24 * 3600_000) && stored.callWall != null && stored.putWall != null) {
      proxy.callWall = stored.callWall;
      proxy.putWall = stored.putWall;
      proxy.zeroGamma = stored.zeroGamma ?? live.price;
      proxy.magnet = stored.magnet ?? live.price;
      proxy.netGex = stored.netGex;
      proxy.note = "Live spot + last walls (options offline)";
      proxy.source = "cached";
    }
    await saveGexState(proxy).catch(() => {});
    return proxy;
  }

  if (stored.zeroGamma != null) {
    return { ...stored, source: "cached", note: "Last known GEX (spot feed failed)" };
  }

  return { ...emptyGex(), note: "All GEX feeds failed" };
}

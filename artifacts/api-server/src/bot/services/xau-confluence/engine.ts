/**
 * XAUUSD multi-confluence bias + trade-plan engine
 *
 * Layers:
 *  1) GLD GEX — auto options chain (Yahoo) + manual /setgex override (bot_kv)
 *  2) HTF structure + true Fib retracement (4H)
 *  3) FRVP (POC / VAH / VAL)
 *  4) LTF FVG + 15m CHoCH/rejection
 *
 * Runtime: TypeScript / Grammy (existing bot). Not a separate Python process.
 */
import { pool } from "@workspace/db";
import { logger } from "../../../lib/logger";

export type Bias = "BUY" | "SELL" | "WAIT";
export type GexRegime = "MEAN_REVERSION" | "TREND_EXPANSION" | "UNKNOWN";

export type GexState = {
  gldSpot: number | null;
  zeroGamma: number | null;
  callWall: number | null;
  putWall: number | null;
  magnet: number | null;
  netGex: number | null;
  source: "manual" | "auto" | "none";
  updatedAt: string | null;
  note?: string;
  /** When true, automated fetch will not overwrite ZG/CW/PW/magnet */
  manualLock?: boolean;
};

export type Candle = { t: number; o: number; h: number; l: number; c: number; v: number };

export type FibLevels = {
  origin: number;
  eq: number;
  r618: number;
  ote: number;
  r786: number;
  impulseEnd: number;
  direction: "bullish" | "bearish";
  swingLow: number;
  swingHigh: number;
};

export type FrvpLevels = { poc: number; vah: number; val: number };

export type ConfluenceResult = {
  bias: Bias;
  score: number;
  maxScore: 4;
  regime: GexRegime;
  price: number;
  gldPrice: number | null;
  ratio: number | null;
  fib: FibLevels | null;
  frvp: FrvpLevels | null;
  fvgNear: "bull" | "bear" | null;
  choch: "bullish" | "bearish" | null;
  chochTf: string;
  gex: GexState;
  gexXau: {
    zeroGamma: number | null;
    callWall: number | null;
    putWall: number | null;
    magnet: number | null;
  };
  entryLow: number | null;
  entryHigh: number | null;
  stop: number | null;
  tp1: number | null;
  tp2: number | null;
  tp3: number | null;
  rr1: number | null;
  rr2: number | null;
  rr3: number | null;
  slNote: string;
  reasons: string[];
  layers: { structure: boolean; zone: boolean; volume: boolean; ltf: boolean };
  at: string;
};

const GEX_KV_KEY = "xau_gex_state";
const YAHOO_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

async function ensureBotKv(): Promise<void> {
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
    await ensureBotKv();
    const r = await pool.query(`SELECT value FROM bot_kv WHERE key = $1 LIMIT 1`, [GEX_KV_KEY]);
    const raw = r.rows[0]?.value as string | undefined;
    if (!raw) {
      return emptyGex();
    }
    return { ...emptyGex(), ...(JSON.parse(raw) as GexState) };
  } catch {
    return emptyGex();
  }
}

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

export async function saveGexState(state: GexState): Promise<void> {
  await ensureBotKv();
  await pool.query(
    `INSERT INTO bot_kv (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [GEX_KV_KEY, JSON.stringify(state)],
  );
}

async function fetchYahooCandles(symbol: string, interval: string, range: string): Promise<Candle[]> {
  const hosts = ["query1", "query2"] as const;
  let lastErr: unknown;
  for (const host of hosts) {
    try {
      const url =
        `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
        `?interval=${interval}&range=${range}&includePrePost=false`;
      const res = await fetch(url, {
        signal: AbortSignal.timeout(18_000),
        headers: { "User-Agent": YAHOO_UA, Accept: "application/json" },
      });
      if (!res.ok) throw new Error(`Yahoo ${symbol} ${interval} HTTP ${res.status}`);
      const data = (await res.json()) as {
        chart?: {
          result?: Array<{
            timestamp?: number[];
            indicators?: {
              quote?: Array<{
                open?: Array<number | null>;
                high?: Array<number | null>;
                low?: Array<number | null>;
                close?: Array<number | null>;
                volume?: Array<number | null>;
              }>;
            };
          }>;
        };
      };
      const result = data.chart?.result?.[0];
      const ts = result?.timestamp ?? [];
      const q = result?.indicators?.quote?.[0];
      if (!ts.length || !q) throw new Error(`Yahoo ${symbol}: empty`);
      const out: Candle[] = [];
      for (let i = 0; i < ts.length; i++) {
        const o = q.open?.[i];
        const h = q.high?.[i];
        const l = q.low?.[i];
        const c = q.close?.[i];
        const v = q.volume?.[i] ?? 0;
        if ([o, h, l, c].some((x) => x == null || !Number.isFinite(x as number))) continue;
        out.push({
          t: ts[i]! * 1000,
          o: o as number,
          h: h as number,
          l: l as number,
          c: c as number,
          v: Number.isFinite(v as number) ? (v as number) : 0,
        });
      }
      if (out.length < 15) throw new Error(`Yahoo ${symbol}: too few bars`);
      return out;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function resample4h(hourly: Candle[]): Candle[] {
  const buckets = new Map<number, Candle[]>();
  for (const c of hourly) {
    const d = new Date(c.t);
    const baseH = Math.floor(d.getUTCHours() / 4) * 4;
    const key = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), baseH);
    const arr = buckets.get(key) ?? [];
    arr.push(c);
    buckets.set(key, arr);
  }
  return [...buckets.keys()]
    .sort((a, b) => a - b)
    .map((k) => {
      const bars = buckets.get(k)!;
      return {
        t: k,
        o: bars[0]!.o,
        h: Math.max(...bars.map((b) => b.h)),
        l: Math.min(...bars.map((b) => b.l)),
        c: bars[bars.length - 1]!.c,
        v: bars.reduce((s, b) => s + (b.v || 0), 0),
      };
    });
}

/* ─── Black-Scholes gamma + GLD options GEX ───────────────────────── */

function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

function bsGamma(S: number, K: number, T: number, sigma: number, r = 0.05): number {
  if (S <= 0 || K <= 0 || T <= 0 || sigma <= 0) return 0;
  const sqrtT = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  return normPdf(d1) / (S * sigma * sqrtT);
}

type OptRow = { strike: number; oi: number; iv: number; type: "call" | "put"; expMs: number };

async function fetchGldOptionsChain(): Promise<{ spot: number; rows: OptRow[] } | null> {
  try {
    const url = "https://query2.finance.yahoo.com/v7/finance/options/GLD";
    const res = await fetch(url, {
      signal: AbortSignal.timeout(20_000),
      headers: { "User-Agent": YAHOO_UA, Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`options HTTP ${res.status}`);
    const data = (await res.json()) as {
      optionChain?: {
        result?: Array<{
          quote?: { regularMarketPrice?: number };
          expirationDates?: number[];
          options?: Array<{
            expirationDate?: number;
            calls?: Array<{ strike?: number; openInterest?: number; impliedVolatility?: number }>;
            puts?: Array<{ strike?: number; openInterest?: number; impliedVolatility?: number }>;
          }>;
        }>;
      };
    };
    const chain = data.optionChain?.result?.[0];
    if (!chain) return null;
    const spot = chain.quote?.regularMarketPrice;
    if (spot == null || !Number.isFinite(spot)) return null;

    // Prefer nearest 1–2 expiries (0DTE / near-term magnet relevant)
    const options = chain.options ?? [];
    const rows: OptRow[] = [];
    for (const block of options.slice(0, 2)) {
      const expMs = (block.expirationDate ?? 0) * 1000;
      for (const c of block.calls ?? []) {
        if (c.strike == null) continue;
        rows.push({
          strike: c.strike,
          oi: c.openInterest ?? 0,
          iv: c.impliedVolatility ?? 0.2,
          type: "call",
          expMs,
        });
      }
      for (const p of block.puts ?? []) {
        if (p.strike == null) continue;
        rows.push({
          strike: p.strike,
          oi: p.openInterest ?? 0,
          iv: p.impliedVolatility ?? 0.2,
          type: "put",
          expMs,
        });
      }
    }
    if (!rows.length) return null;
    return { spot, rows };
  } catch (err) {
    logger.warn({ err }, "GLD options chain fetch failed");
    return null;
  }
}

function computeGexFromChain(spot: number, rows: OptRow[]): Partial<GexState> {
  const now = Date.now();
  const byStrike = new Map<number, { callGex: number; putGex: number; callOi: number; putOi: number }>();

  for (const row of rows) {
    const T = Math.max((row.expMs - now) / (365.25 * 24 * 3600 * 1000), 1 / 365);
    const sigma = Math.max(0.05, Math.min(2, row.iv || 0.2));
    const g = bsGamma(spot, row.strike, T, sigma);
    // Dealer GEX convention (scaled): OI * 100 * gamma * S^2 * 0.01
    const gex = row.oi * 100 * g * spot * spot * 0.01;
    const cur = byStrike.get(row.strike) ?? { callGex: 0, putGex: 0, callOi: 0, putOi: 0 };
    if (row.type === "call") {
      cur.callGex += gex;
      cur.callOi += row.oi;
    } else {
      cur.putGex -= gex; // puts contribute negative dealer GEX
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

  // Cumulative net from low strikes → find zero cross for Zero Gamma
  let cum = 0;
  let zeroGamma: number | null = null;
  let prevCum = 0;
  let prevK = strikes[0] ?? spot;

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
    if (zeroGamma == null && prevCum <= 0 && cum >= 0) {
      // linear interpolate
      const w = Math.abs(cum - prevCum) < 1e-9 ? 0.5 : Math.abs(prevCum) / Math.abs(cum - prevCum);
      zeroGamma = prevK + (k - prevK) * w;
    }
    if (zeroGamma == null && prevCum >= 0 && cum <= 0) {
      const w = Math.abs(cum - prevCum) < 1e-9 ? 0.5 : Math.abs(prevCum) / Math.abs(cum - prevCum);
      zeroGamma = prevK + (k - prevK) * w;
    }
    prevCum = cum;
    prevK = k;
  }

  if (zeroGamma == null) zeroGamma = spot; // fallback near spot

  // Magnet: near-term high OI strike closest to spot
  let magnet: number | null = null;
  let bestOi = -1;
  for (const k of strikes) {
    if (Math.abs(k - spot) > spot * 0.05) continue;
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
  };
}

/** Auto GEX; respects manualLock so /setgex wins until unlocked */
export async function resolveGexState(): Promise<GexState> {
  const stored = await loadGexState();
  if (stored.manualLock && stored.source === "manual") {
    // Still refresh spot for ratio if possible
    try {
      const g = await fetchYahooCandles("GLD", "1d", "5d");
      return { ...stored, gldSpot: g[g.length - 1]!.c };
    } catch {
      return stored;
    }
  }

  const chain = await fetchGldOptionsChain();
  if (chain) {
    const computed = computeGexFromChain(chain.spot, chain.rows);
    const merged: GexState = {
      ...stored,
      ...computed,
      source: "auto",
      manualLock: false,
      updatedAt: new Date().toISOString(),
    };
    // Cache auto result for fallback if next fetch fails
    await saveGexState(merged).catch(() => {});
    return merged;
  }

  // Fallback to last stored (manual or prior auto)
  if (stored.zeroGamma != null || stored.source === "manual") {
    logger.info({ source: stored.source }, "Using stored GEX (auto chain unavailable)");
    return stored;
  }

  // Spot-only stub
  try {
    const g = await fetchYahooCandles("GLD", "1d", "5d");
    return {
      ...emptyGex(),
      gldSpot: g[g.length - 1]!.c,
      source: "none",
      updatedAt: new Date().toISOString(),
      note: "options unavailable — set /setgex",
    };
  } catch {
    return stored;
  }
}

/* ─── Structure / FRVP / LTF ──────────────────────────────────────── */

type Swing = { i: number; price: number; kind: "high" | "low" };

function detectSwings(candles: Candle[], left = 2, right = 2): Swing[] {
  const swings: Swing[] = [];
  for (let i = left; i < candles.length - right; i++) {
    const hi = candles[i]!.h;
    const lo = candles[i]!.l;
    let isHigh = true;
    let isLow = true;
    for (let j = i - left; j <= i + right; j++) {
      if (j === i) continue;
      if (candles[j]!.h >= hi) isHigh = false;
      if (candles[j]!.l <= lo) isLow = false;
    }
    if (isHigh) swings.push({ i, price: hi, kind: "high" });
    if (isLow) swings.push({ i, price: lo, kind: "low" });
  }
  return swings;
}

function lastImpulseFib(candles: Candle[]): FibLevels | null {
  const swings = detectSwings(candles, 2, 2);
  if (swings.length < 2) return null;
  const recent = swings.slice(-14);
  let swingHigh: Swing | null = null;
  let swingLow: Swing | null = null;
  for (let i = recent.length - 1; i >= 0; i--) {
    const s = recent[i]!;
    if (!swingHigh && s.kind === "high") swingHigh = s;
    if (!swingLow && s.kind === "low") swingLow = s;
    if (swingHigh && swingLow) break;
  }
  if (!swingHigh || !swingLow) return null;
  const direction: "bullish" | "bearish" = swingHigh.i > swingLow.i ? "bullish" : "bearish";
  const high = Math.max(swingHigh.price, swingLow.price);
  const low = Math.min(swingHigh.price, swingLow.price);
  const range = high - low;
  if (range <= 0) return null;
  const impulseEnd = direction === "bullish" ? high : low;
  const origin = direction === "bullish" ? low : high;
  const level = (r: number) => (direction === "bullish" ? impulseEnd - range * r : impulseEnd + range * r);
  return {
    origin,
    eq: level(0.5),
    r618: level(0.618),
    ote: level(0.705),
    r786: level(0.786),
    impulseEnd,
    direction,
    swingLow: low,
    swingHigh: high,
  };
}

function computeFrvp(candles: Candle[], low: number, high: number, bins = 48): FrvpLevels | null {
  if (high <= low || candles.length < 5) return null;
  const width = (high - low) / bins;
  const vol = new Array(bins).fill(0) as number[];
  let total = 0;
  for (const c of candles) {
    const mid = (c.h + c.l + c.c) / 3;
    if (mid < low || mid > high) continue;
    let idx = Math.floor((mid - low) / width);
    if (idx >= bins) idx = bins - 1;
    if (idx < 0) idx = 0;
    const v = c.v > 0 ? c.v : Math.max(1, (c.h - c.l) * 100);
    vol[idx]! += v;
    total += v;
  }
  if (total <= 0) return null;
  let pocIdx = 0;
  for (let i = 1; i < bins; i++) if (vol[i]! > vol[pocIdx]!) pocIdx = i;
  const target = total * 0.7;
  let acc = vol[pocIdx]!;
  let lo = pocIdx;
  let hi = pocIdx;
  while (acc < target && (lo > 0 || hi < bins - 1)) {
    const left = lo > 0 ? vol[lo - 1]! : -1;
    const right = hi < bins - 1 ? vol[hi + 1]! : -1;
    if (right >= left) {
      if (hi < bins - 1) {
        hi++;
        acc += vol[hi]!;
      } else if (lo > 0) {
        lo--;
        acc += vol[lo]!;
      } else break;
    } else if (lo > 0) {
      lo--;
      acc += vol[lo]!;
    } else if (hi < bins - 1) {
      hi++;
      acc += vol[hi]!;
    } else break;
  }
  return {
    poc: low + (pocIdx + 0.5) * width,
    val: low + lo * width,
    vah: low + (hi + 1) * width,
  };
}

function detectFvgs(candles: Candle[]): { nearBull: boolean; nearBear: boolean } {
  const price = candles[candles.length - 1]!.c;
  let nearBull = false;
  let nearBear = false;
  for (let i = 2; i < candles.length; i++) {
    if (candles[i]!.l > candles[i - 2]!.h) {
      const top = candles[i]!.l;
      const bot = candles[i - 2]!.h;
      if (price >= bot * 0.997 && price <= top * 1.003) nearBull = true;
    }
    if (candles[i]!.h < candles[i - 2]!.l) {
      const top = candles[i - 2]!.l;
      const bot = candles[i]!.h;
      if (price >= bot * 0.997 && price <= top * 1.003) nearBear = true;
    }
  }
  return { nearBull, nearBear };
}

function detectChoch(candles: Candle[]): "bullish" | "bearish" | null {
  const swings = detectSwings(candles, 2, 2);
  if (swings.length < 3) return null;
  const price = candles[candles.length - 1]!.c;
  const last = swings[swings.length - 1]!;
  const prevOpp = [...swings].reverse().find((s) => s.kind !== last.kind && s.i < last.i);
  if (!prevOpp) return null;
  const look = candles.slice(-8);
  if (last.kind === "low" && look.some((c) => c.c > prevOpp.price) && price > prevOpp.price) return "bullish";
  if (last.kind === "high" && look.some((c) => c.c < prevOpp.price) && price < prevOpp.price) return "bearish";
  const lastBar = candles[candles.length - 1]!;
  const body = Math.abs(lastBar.c - lastBar.o) || 1e-9;
  const upper = lastBar.h - Math.max(lastBar.c, lastBar.o);
  const lower = Math.min(lastBar.c, lastBar.o) - lastBar.l;
  if (lower > body * 1.6 && lower > upper) return "bullish";
  if (upper > body * 1.6 && upper > lower) return "bearish";
  return null;
}

function atr(candles: Candle[], n = 14): number {
  if (candles.length < n + 1) return candles[candles.length - 1]!.h - candles[candles.length - 1]!.l;
  let sum = 0;
  for (let i = candles.length - n; i < candles.length; i++) {
    const c = candles[i]!;
    const prev = candles[i - 1]!;
    const tr = Math.max(c.h - c.l, Math.abs(c.h - prev.c), Math.abs(c.l - prev.c));
    sum += tr;
  }
  return sum / n;
}

function nearLevel(price: number, level: number, tolPct = 0.15): boolean {
  return Math.abs(price - level) / level <= tolPct / 100;
}

function inBand(price: number, a: number, b: number): boolean {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return price >= lo && price <= hi;
}

function rr(entry: number, stop: number, tp: number): number {
  const risk = Math.abs(entry - stop);
  if (risk < 1e-9) return 0;
  return Math.abs(tp - entry) / risk;
}

/* ─── Main analysis ───────────────────────────────────────────────── */

export async function runXauConfluenceAnalysis(): Promise<ConfluenceResult> {
  const reasons: string[] = [];
  const layers = { structure: false, zone: false, volume: false, ltf: false };

  const [m30, h1, m15] = await Promise.all([
    fetchYahooCandles("GC=F", "30m", "10d"),
    fetchYahooCandles("GC=F", "60m", "60d"),
    fetchYahooCandles("GC=F", "15m", "5d").catch(() => [] as Candle[]),
  ]);
  const h4 = resample4h(h1);
  const price = m30[m30.length - 1]!.c;
  const atr30 = atr(m30, 14);

  const gex = await resolveGexState();
  let gldPrice = gex.gldSpot;
  if (gldPrice == null) {
    try {
      const g = await fetchYahooCandles("GLD", "1d", "5d");
      gldPrice = g[g.length - 1]!.c;
    } catch {
      gldPrice = null;
    }
  }
  const ratio = gldPrice && gldPrice > 0 ? price / gldPrice : null;
  const convert = (lvl: number | null) => (lvl != null && ratio != null ? lvl * ratio : null);

  const gexXau = {
    zeroGamma: convert(gex.zeroGamma),
    callWall: convert(gex.callWall),
    putWall: convert(gex.putWall),
    magnet: convert(gex.magnet),
  };

  let regime: GexRegime = "UNKNOWN";
  if (gexXau.zeroGamma != null) {
    if (price > gexXau.zeroGamma) {
      regime = "MEAN_REVERSION";
      reasons.push("XAU > Zero Gamma → Fade Extremes");
    } else {
      regime = "TREND_EXPANSION";
      reasons.push("XAU < Zero Gamma → Trend Expansion");
    }
  } else {
    reasons.push("GEX incomplete — /setgex or wait for auto options");
  }

  const fib = lastImpulseFib(h4.length >= 25 ? h4 : h1);
  if (fib) {
    layers.structure = true;
    reasons.push(`Impulse ${fib.direction} ${fib.swingLow.toFixed(1)}–${fib.swingHigh.toFixed(1)}`);
  }

  const frvp = fib ? computeFrvp(h4.length >= 20 ? h4 : h1, fib.swingLow, fib.swingHigh) : null;

  const fvg30 = detectFvgs(m30);
  const fvg15 = m15.length >= 20 ? detectFvgs(m15) : { nearBull: false, nearBear: false };
  const choch15 = m15.length >= 30 ? detectChoch(m15) : null;
  const choch30 = detectChoch(m30);
  const choch = choch15 ?? choch30;
  const chochTf = choch15 ? "15m" : choch30 ? "30m" : "—";

  let inDiscount = false;
  let inPremium = false;
  let inDeep = false;
  if (fib) {
    if (fib.direction === "bullish") {
      inDiscount = inBand(price, fib.ote, fib.eq) || nearLevel(price, fib.r618, 0.12);
      inDeep = inBand(price, fib.r786, fib.ote);
      if (inDiscount || inDeep) layers.zone = true;
    } else {
      inPremium = inBand(price, fib.eq, fib.ote) || nearLevel(price, fib.r618, 0.12);
      inDeep = inBand(price, fib.ote, fib.r786);
      if (inPremium || inDeep) layers.zone = true;
    }
  }

  if (frvp && (nearLevel(price, frvp.poc, 0.12) || nearLevel(price, frvp.val, 0.12) || nearLevel(price, frvp.vah, 0.12))) {
    layers.volume = true;
  }

  const fvgNear: "bull" | "bear" | null =
    fvg15.nearBull || fvg30.nearBull ? "bull" : fvg15.nearBear || fvg30.nearBear ? "bear" : null;

  if (choch === "bullish" || fvgNear === "bull") layers.ltf = true;
  if (choch === "bearish" || fvgNear === "bear") layers.ltf = true;
  if (choch) reasons.push(`${chochTf} ${choch} CHoCH/rejection`);
  if (fvgNear) reasons.push(`${fvgNear === "bull" ? "Bull" : "Bear"} FVG reaction`);

  const blockedLong =
    gexXau.callWall != null && price >= gexXau.callWall * 0.997 && price <= gexXau.callWall * 1.005;
  const blockedShort =
    gexXau.putWall != null && price <= gexXau.putWall * 1.003 && price >= gexXau.putWall * 0.995;

  let bias: Bias = "WAIT";
  let entryLow: number | null = null;
  let entryHigh: number | null = null;
  let stop: number | null = null;
  let tp1: number | null = null;
  let tp2: number | null = null;
  let tp3: number | null = null;
  let slNote = "";

  if (fib?.direction === "bullish" && (inDiscount || inDeep) && !blockedLong) {
    const ltfOk = choch === "bullish" || fvgNear === "bull" || (layers.volume && choch !== "bearish");
    if (ltfOk || layers.volume) {
      bias = "BUY";
      entryLow = Math.min(fib.ote, fib.r618);
      entryHigh = Math.max(fib.eq, fib.r618);
      // SL beyond 0.786 / origin + ATR buffer (not inside 0.618 noise)
      const structural = Math.min(fib.r786, fib.origin) - atr30 * 0.35;
      stop = structural;
      slNote = "Below 0.786 / origin + ATR buffer";
      // TPs
      tp1 = regime === "MEAN_REVERSION" && frvp ? frvp.poc : fib.eq;
      tp2 = fib.impulseEnd;
      tp3 =
        gexXau.callWall != null
          ? gexXau.callWall
          : frvp
            ? frvp.vah + (frvp.vah - frvp.val) * 0.5
            : fib.impulseEnd + (fib.swingHigh - fib.swingLow) * 0.25;
      // Enforce min 1:1.5 to TP1 by widening SL if needed
      const mid = (entryLow + entryHigh) / 2;
      if (tp1 != null && stop != null && rr(mid, stop, tp1) < 1.5) {
        stop = mid - Math.abs(tp1 - mid) / 1.5;
        slNote += " (R:R adjusted)";
      }
    }
  } else if (fib?.direction === "bearish" && (inPremium || inDeep) && !blockedShort) {
    const ltfOk = choch === "bearish" || fvgNear === "bear" || (layers.volume && choch !== "bullish");
    if (ltfOk || layers.volume) {
      bias = "SELL";
      entryLow = Math.min(fib.eq, fib.r618);
      entryHigh = Math.max(fib.ote, fib.r618);
      const structural = Math.max(fib.r786, fib.origin) + atr30 * 0.35;
      stop = structural;
      slNote = "Above 0.786 / origin + ATR buffer";
      tp1 = regime === "MEAN_REVERSION" && frvp ? frvp.poc : fib.eq;
      if (regime === "MEAN_REVERSION" && frvp) tp1 = frvp.val;
      tp2 = fib.impulseEnd;
      tp3 =
        gexXau.zeroGamma != null
          ? gexXau.zeroGamma
          : gexXau.putWall != null
            ? gexXau.putWall
            : frvp
              ? frvp.val - (frvp.vah - frvp.val) * 0.5
              : fib.impulseEnd - (fib.swingHigh - fib.swingLow) * 0.25;
      const mid = (entryLow + entryHigh) / 2;
      if (tp1 != null && stop != null && rr(mid, stop, tp1) < 1.5) {
        stop = mid + Math.abs(tp1 - mid) / 1.5;
        slNote += " (R:R adjusted)";
      }
    }
  }

  if (blockedLong && bias === "BUY") {
    bias = "WAIT";
    reasons.push("Blocked under Call Wall");
  }
  if (blockedShort && bias === "SELL") {
    bias = "WAIT";
    reasons.push("Blocked above Put Wall");
  }
  if (bias === "WAIT") {
    if (!layers.zone) reasons.push("Outside 0.5–0.786 zone");
    if (!layers.ltf) reasons.push("No LTF CHoCH/FVG confirmation");
  }

  let score = 0;
  if (layers.structure) score++;
  if (layers.zone) score++;
  if (layers.volume) score++;
  if (layers.ltf) score++;
  if (bias === "WAIT" && score > 2 && !layers.ltf) score = Math.min(score, 2);

  const midEntry =
    entryLow != null && entryHigh != null ? (entryLow + entryHigh) / 2 : entryLow ?? entryHigh;
  const rr1 = midEntry != null && stop != null && tp1 != null ? rr(midEntry, stop, tp1) : null;
  const rr2 = midEntry != null && stop != null && tp2 != null ? rr(midEntry, stop, tp2) : null;
  const rr3 = midEntry != null && stop != null && tp3 != null ? rr(midEntry, stop, tp3) : null;

  return {
    bias,
    score,
    maxScore: 4,
    regime,
    price,
    gldPrice,
    ratio,
    fib,
    frvp,
    fvgNear,
    choch,
    chochTf,
    gex,
    gexXau,
    entryLow,
    entryHigh,
    stop,
    tp1,
    tp2,
    tp3,
    rr1,
    rr2,
    rr3,
    slNote,
    reasons,
    layers,
    at: new Date().toISOString(),
  };
}

function f(n: number | null, d = 2): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}

export function formatConfluenceMessage(r: ConfluenceResult): string {
  const emoji = r.bias === "BUY" ? "🟢" : r.bias === "SELL" ? "🔴" : "⚪";
  const regimeLabel =
    r.regime === "MEAN_REVERSION"
      ? "Fade Extremes (Positive GEX / above ZG)"
      : r.regime === "TREND_EXPANSION"
        ? "Trend Expansion (below ZG)"
        : "Unknown (set GEX)";

  const lines: string[] = [
    `*XAUUSD 30M — FINAL BIAS: ${r.bias} (${r.score}/${r.maxScore} Confluence)* ${emoji}`,
    ``,
    `*GEX Regime:* ${regimeLabel}`,
    r.gldPrice != null
      ? `GLD $${f(r.gldPrice, 2)} · source *${r.gex.source}*${r.gex.netGex != null ? ` · NetGEX ${r.gex.netGex.toExponential(2)}` : ""}`
      : `GEX source *${r.gex.source}*`,
    `*Spot GEX→XAU:* CW ${f(r.gexXau.callWall, 1)} · ZG ${f(r.gexXau.zeroGamma, 1)} · PW ${f(r.gexXau.putWall, 1)}` +
      (r.gexXau.magnet != null ? ` · Mag ${f(r.gexXau.magnet, 1)}` : ""),
    ``,
  ];

  if (r.fib) {
    lines.push(
      `*Zone & Structure:* ${r.fib.direction} impulse · Fib 0.618–0.705 (${f(r.fib.r618, 1)}–${f(r.fib.ote, 1)}) · EQ ${f(r.fib.eq, 1)} · 0.786 ${f(r.fib.r786, 1)}`,
    );
  }
  if (r.frvp) {
    lines.push(`*FRVP:* VAL ${f(r.frvp.val, 1)} · POC ${f(r.frvp.poc, 1)} · VAH ${f(r.frvp.vah, 1)}`);
  }
  const confBits: string[] = [];
  if (r.fvgNear) confBits.push(`${r.fvgNear === "bull" ? "Bull" : "Bear"} FVG`);
  if (r.choch) confBits.push(`${r.chochTf} ${r.choch} CHoCH`);
  if (confBits.length) lines.push(`*LTF:* ${confBits.join(" + ")}`);
  lines.push(
    `*Layers:* S${r.layers.structure ? "✅" : "❌"} Z${r.layers.zone ? "✅" : "❌"} V${r.layers.volume ? "✅" : "❌"} LTF${r.layers.ltf ? "✅" : "❌"}`,
  );
  lines.push(``);

  if (r.bias !== "WAIT" && r.entryLow != null && r.entryHigh != null) {
    lines.push(`*TRADE PLAN — ${r.bias} XAUUSD*`);
    lines.push(`• *Entry Zone:* ${f(r.entryLow, 1)} – ${f(r.entryHigh, 1)}`);
    lines.push(`• *Stop Loss:* ${f(r.stop, 1)}${r.slNote ? ` _(${r.slNote})_` : ""}`);
    lines.push(`• *TP1:* ${f(r.tp1, 1)}${r.rr1 != null ? ` _(R:R ${r.rr1.toFixed(2)})_` : ""}`);
    lines.push(`• *TP2:* ${f(r.tp2, 1)}${r.rr2 != null ? ` _(R:R ${r.rr2.toFixed(2)})_` : ""}`);
    lines.push(`• *TP3:* ${f(r.tp3, 1)}${r.rr3 != null ? ` _(R:R ${r.rr3.toFixed(2)})_` : ""}`);
  } else {
    lines.push(`*TRADE PLAN:* No valid entry — *WAIT*`);
  }

  if (r.reasons.length) {
    lines.push(``);
    lines.push(`*Notes:* ${r.reasons.slice(0, 5).join(" · ")}`);
  }
  lines.push(``);
  lines.push(`_${new Date(r.at).toLocaleString("en-GB", { timeZone: "Africa/Nairobi" })} EAT · spot ${f(r.price, 2)}_`);
  return lines.join("\n");
}

export function parseSetGexArgs(text: string): Partial<GexState> | { error: string } {
  const body = text.replace(/^\/setgex(@\w+)?/i, "").trim();
  if (!body) {
    return {
      error:
        "Usage (GLD levels):\n/setgex spot=180 zg=178 cw=185 pw=175 magnet=182\n\nLocks manual override until you pass unlock=1",
    };
  }
  const out: Partial<GexState> = {};
  const map: Record<string, keyof GexState> = {
    spot: "gldSpot",
    gld: "gldSpot",
    zg: "zeroGamma",
    zerogamma: "zeroGamma",
    cw: "callWall",
    callwall: "callWall",
    pw: "putWall",
    putwall: "putWall",
    magnet: "magnet",
    mag: "magnet",
  };
  let unlock = false;
  for (const part of body.split(/[\s,]+/)) {
    const m = part.match(/^([a-zA-Z_]+)=([0-9]+(?:\.[0-9]+)?)$/);
    if (!m) continue;
    if (m[1]!.toLowerCase() === "unlock" && m[2] === "1") {
      unlock = true;
      continue;
    }
    const key = map[m[1]!.toLowerCase()];
    if (!key) continue;
    const val = Number(m[2]);
    if (!Number.isFinite(val)) continue;
    (out as Record<string, number | null>)[key] = val;
  }
  if (unlock) {
    out.manualLock = false;
    out.source = "auto";
  }
  if (Object.keys(out).length === 0) {
    return { error: "No valid keys. Example: /setgex spot=180 zg=178 cw=185 pw=175" };
  }
  if (!unlock) {
    out.manualLock = true;
    out.source = "manual";
  }
  return out;
}

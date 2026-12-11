/**
 * XAUUSD multi-confluence bias + *scalper* trade-plan engine
 * Plans must have valid geometry: SL outside entry, TP1 ≥ 1.5R, price near entry.
 */
import { logger } from "../../../lib/logger";
import {
  resolveGexState,
  loadGexState,
  saveGexState,
  type GexState,
} from "./gex";

export type { GexState };
export { loadGexState, saveGexState, resolveGexState };

export type Bias = "BUY" | "SELL" | "WAIT";
export type GexRegime = "MEAN_REVERSION" | "TREND_EXPANSION" | "UNKNOWN";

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
  rangePts: number;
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
  planValid: boolean;
  reasons: string[];
  layers: { structure: boolean; zone: boolean; volume: boolean; ltf: boolean };
  at: string;
};

const YAHOO_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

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

function zigzag(swings: Swing[]): Swing[] {
  if (!swings.length) return [];
  const zz: Swing[] = [swings[0]!];
  for (let i = 1; i < swings.length; i++) {
    const s = swings[i]!;
    const last = zz[zz.length - 1]!;
    if (s.kind === last.kind) {
      if (s.kind === "high" && s.price >= last.price) zz[zz.length - 1] = s;
      if (s.kind === "low" && s.price <= last.price) zz[zz.length - 1] = s;
    } else {
      zz.push(s);
    }
  }
  return zz;
}

function atr(candles: Candle[], n = 14): number {
  if (candles.length < n + 1) {
    return Math.max(1, candles[candles.length - 1]!.h - candles[candles.length - 1]!.l);
  }
  let sum = 0;
  for (let i = candles.length - n; i < candles.length; i++) {
    const c = candles[i]!;
    const prev = candles[i - 1]!;
    sum += Math.max(c.h - c.l, Math.abs(c.h - prev.c), Math.abs(c.l - prev.c));
  }
  return sum / n;
}

function lastImpulseFib(candles: Candle[]): FibLevels | null {
  if (candles.length < 30) return null;
  const price = candles[candles.length - 1]!.c;
  const atrVal = atr(candles, 14);
  const minRange = Math.max(price * 0.012, atrVal * 2.5);

  const zz = zigzag(detectSwings(candles, 3, 3));
  if (zz.length < 2) return null;

  type Leg = { start: Swing; end: Swing; range: number; direction: "bullish" | "bearish" };
  const legs: Leg[] = [];

  for (let i = zz.length - 1; i >= 1; i--) {
    const end = zz[i]!;
    const start = zz[i - 1]!;
    if (end.kind === start.kind) continue;
    const range = Math.abs(end.price - start.price);
    if (range < minRange) continue;
    const direction: "bullish" | "bearish" =
      end.kind === "high" && start.kind === "low"
        ? "bullish"
        : end.kind === "low" && start.kind === "high"
          ? "bearish"
          : end.price > start.price
            ? "bullish"
            : "bearish";
    legs.push({ start, end, range, direction });
  }

  if (!legs.length) {
    const tmp: Leg[] = [];
    for (let i = zz.length - 1; i >= 1 && tmp.length < 8; i--) {
      const end = zz[i]!;
      const start = zz[i - 1]!;
      if (end.kind === start.kind) continue;
      const range = Math.abs(end.price - start.price);
      const direction: "bullish" | "bearish" =
        end.kind === "high" ? "bullish" : end.kind === "low" ? "bearish" : end.price > start.price ? "bullish" : "bearish";
      tmp.push({ start, end, range, direction });
    }
    tmp.sort((a, b) => b.range - a.range);
    if (tmp[0] && tmp[0].range >= minRange * 0.7) legs.push(tmp[0]);
  }

  if (!legs.length) return null;

  let chosen = legs[0]!;
  for (const leg of legs) {
    const hi = Math.max(leg.start.price, leg.end.price);
    const lo = Math.min(leg.start.price, leg.end.price);
    const pad = (hi - lo) * 0.08;
    if (price >= lo - pad && price <= hi + pad) {
      chosen = leg;
      break;
    }
  }

  const high = Math.max(chosen.start.price, chosen.end.price);
  const low = Math.min(chosen.start.price, chosen.end.price);
  const range = high - low;
  if (range <= 0) return null;

  const direction = chosen.direction;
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
    rangePts: range,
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
  const start = Math.max(2, candles.length - 40);
  for (let i = start; i < candles.length; i++) {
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
  const swings = zigzag(detectSwings(candles, 2, 2));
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
  if (lower > body * 1.8 && lower > upper * 1.2) return "bullish";
  if (upper > body * 1.8 && upper > lower * 1.2) return "bearish";
  return null;
}

function nearLevel(price: number, level: number, tolPct = 0.12): boolean {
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

/** Scalper plan: tight entry around price, SL outside, TP1 = 1.5–2R */
function buildScalpPlan(opts: {
  side: "BUY" | "SELL";
  price: number;
  fib: FibLevels;
  frvp: FrvpLevels | null;
  atr: number;
  gexXau: { zeroGamma: number | null; callWall: number | null; putWall: number | null };
  regime: GexRegime;
}): {
  entryLow: number;
  entryHigh: number;
  stop: number;
  tp1: number;
  tp2: number;
  tp3: number;
  slNote: string;
  valid: boolean;
  failReason?: string;
} {
  const { side, price, fib, frvp, atr: a, gexXau, regime } = opts;

  // Risk band for scalpers on XAU: ~8–18 pts typical, driven by ATR
  const risk = Math.max(8, Math.min(18, a * 0.55));
  const entryHalf = Math.max(3, Math.min(8, a * 0.25)); // tight zone around reaction

  // Anchor entry near where price is reacting (not the entire OTE→EQ band)
  let anchor = price;
  if (side === "BUY") {
    const candidates = [fib.ote, fib.r618, fib.eq, frvp?.val, frvp?.poc].filter(
      (x): x is number => x != null && Number.isFinite(x),
    );
    // Prefer nearest structural support at or below price
    const below = candidates.filter((c) => c <= price + 2).sort((x, y) => y - x);
    if (below[0] != null) anchor = below[0];
  } else {
    const candidates = [fib.ote, fib.r618, fib.eq, frvp?.vah, frvp?.poc].filter(
      (x): x is number => x != null && Number.isFinite(x),
    );
    const above = candidates.filter((c) => c >= price - 2).sort((x, y) => x - y);
    if (above[0] != null) anchor = above[0];
  }

  let entryLow = anchor - entryHalf;
  let entryHigh = anchor + entryHalf;
  // Keep entry inside the structural discount/premium band
  if (side === "BUY") {
    entryLow = Math.max(entryLow, Math.min(fib.r786, fib.ote) - 2);
    entryHigh = Math.min(entryHigh, fib.eq + 2);
  } else {
    entryHigh = Math.min(entryHigh, Math.max(fib.r786, fib.ote) + 2);
    entryLow = Math.max(entryLow, fib.eq - 2);
  }
  if (entryLow > entryHigh) {
    const mid = (entryLow + entryHigh) / 2;
    entryLow = mid - entryHalf;
    entryHigh = mid + entryHalf;
  }

  const entryMid = (entryLow + entryHigh) / 2;

  let stop: number;
  let slNote: string;
  if (side === "BUY") {
    // SL below entry AND below 0.786 / local structure
    const structural = Math.min(fib.r786, fib.origin) - Math.max(2, a * 0.15);
    stop = Math.min(entryLow - risk, structural);
    // Hard rule: SL must be strictly below entryLow
    if (stop >= entryLow) stop = entryLow - risk;
    slNote = `Below entry · risk ~${risk.toFixed(0)} pts`;
  } else {
    const structural = Math.max(fib.r786, fib.origin) + Math.max(2, a * 0.15);
    stop = Math.max(entryHigh + risk, structural);
    if (stop <= entryHigh) stop = entryHigh + risk;
    slNote = `Above entry · risk ~${risk.toFixed(0)} pts`;
  }

  const riskPts = Math.abs(entryMid - stop);

  // TP1: scalp 1.6R (primary)
  let tp1 = side === "BUY" ? entryMid + riskPts * 1.6 : entryMid - riskPts * 1.6;

  // TP2: next structure (EQ / POC / opposing VA)
  let tp2: number;
  if (side === "BUY") {
    tp2 = frvp && regime === "MEAN_REVERSION" ? Math.max(frvp.poc, fib.eq) : fib.eq;
    if (tp2 <= entryMid + riskPts) tp2 = entryMid + riskPts * 2.5;
    // Cap TP2 for scalpers: max ~3.5R unless impulse end is closer
    const cap = entryMid + riskPts * 3.5;
    const impulse = fib.impulseEnd;
    tp2 = Math.min(Math.max(tp2, entryMid + riskPts * 2.2), Math.max(cap, Math.min(impulse, entryMid + riskPts * 5)));
  } else {
    tp2 = frvp && regime === "MEAN_REVERSION" ? Math.min(frvp.poc, fib.eq) : fib.eq;
    if (tp2 >= entryMid - riskPts) tp2 = entryMid - riskPts * 2.5;
    const cap = entryMid - riskPts * 3.5;
    const impulse = fib.impulseEnd;
    tp2 = Math.max(Math.min(tp2, entryMid - riskPts * 2.2), Math.min(cap, Math.max(impulse, entryMid - riskPts * 5)));
  }

  // TP3: impulse extreme or GEX wall (runner — optional)
  let tp3: number;
  if (side === "BUY") {
    tp3 = gexXau.callWall != null && gexXau.callWall > tp2 ? gexXau.callWall : fib.impulseEnd;
    if (tp3 <= tp2) tp3 = tp2 + riskPts;
  } else {
    tp3 =
      gexXau.putWall != null && gexXau.putWall < tp2
        ? gexXau.putWall
        : gexXau.zeroGamma != null && gexXau.zeroGamma < tp2
          ? gexXau.zeroGamma
          : fib.impulseEnd;
    if (tp3 >= tp2) tp3 = tp2 - riskPts;
  }

  // Geometry validation
  if (side === "BUY") {
    if (!(stop < entryLow && entryLow < entryHigh && tp1 > entryHigh)) {
      return {
        entryLow,
        entryHigh,
        stop,
        tp1,
        tp2,
        tp3,
        slNote,
        valid: false,
        failReason: "BUY geometry invalid (SL/entry/TP order)",
      };
    }
  } else if (!(stop > entryHigh && entryLow < entryHigh && tp1 < entryLow)) {
    return {
      entryLow,
      entryHigh,
      stop,
      tp1,
      tp2,
      tp3,
      slNote,
      valid: false,
      failReason: "SELL geometry invalid (SL/entry/TP order)",
    };
  }

  if (rr(entryMid, stop, tp1) < 1.4) {
    return {
      entryLow,
      entryHigh,
      stop,
      tp1,
      tp2,
      tp3,
      slNote,
      valid: false,
      failReason: "TP1 R:R < 1.4",
    };
  }

  // Price must be near the entry zone (scalper can actually take it now)
  const nearEntry =
    price >= entryLow - risk * 0.35 && price <= entryHigh + risk * 0.35;
  if (!nearEntry) {
    return {
      entryLow,
      entryHigh,
      stop,
      tp1,
      tp2,
      tp3,
      slNote,
      valid: false,
      failReason: `Price ${price.toFixed(1)} not near entry ${entryLow.toFixed(1)}–${entryHigh.toFixed(1)}`,
    };
  }

  return { entryLow, entryHigh, stop, tp1, tp2, tp3, slNote, valid: true };
}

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
  const gldPrice = gex.gldSpot;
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
      reasons.push("XAU > ZG → Fade Extremes");
    } else {
      regime = "TREND_EXPANSION";
      reasons.push("XAU < ZG → Trend Expansion");
    }
  }

  if (gex.source === "auto") reasons.push("GEX live options");
  else if (gex.source === "cached") reasons.push("GEX cached + live spot");
  else if (gex.source === "proxy") reasons.push("GEX proxy (options offline)");
  else if (gex.source === "manual") reasons.push("GEX manual");

  const fib = lastImpulseFib(h4.length >= 40 ? h4 : h1);
  if (fib) {
    layers.structure = true;
    reasons.push(
      `Impulse ${fib.direction} ${fib.swingLow.toFixed(1)}–${fib.swingHigh.toFixed(1)} (${fib.rangePts.toFixed(0)} pts)`,
    );
  } else {
    reasons.push("No significant HTF impulse");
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
  let inCore = false;
  if (fib) {
    if (fib.direction === "bullish") {
      inCore = inBand(price, fib.ote, fib.eq) || nearLevel(price, fib.r618, 0.12);
      inDiscount = inCore || inBand(price, fib.r786, fib.ote);
      if (inDiscount) layers.zone = true;
    } else {
      inCore = inBand(price, fib.eq, fib.ote) || nearLevel(price, fib.r618, 0.12);
      inPremium = inCore || inBand(price, fib.ote, fib.r786);
      if (inPremium) layers.zone = true;
    }
  }

  if (frvp && (nearLevel(price, frvp.poc, 0.12) || nearLevel(price, frvp.val, 0.12) || nearLevel(price, frvp.vah, 0.12))) {
    layers.volume = true;
  }

  const fvgNear: "bull" | "bear" | null =
    fvg15.nearBull || fvg30.nearBull ? "bull" : fvg15.nearBear || fvg30.nearBear ? "bear" : null;

  if (choch === "bullish" || fvgNear === "bull") layers.ltf = true;
  if (choch === "bearish" || fvgNear === "bear") layers.ltf = true;
  if (choch) reasons.push(`${chochTf} ${choch} CHoCH`);
  if (fvgNear) reasons.push(`${fvgNear === "bull" ? "Bull" : "Bear"} FVG`);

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
  let planValid = false;

  const bullLtf = choch === "bullish" || fvgNear === "bull";
  const bearLtf = choch === "bearish" || fvgNear === "bear";

  if (fib?.direction === "bullish" && inDiscount && !blockedLong) {
    const ok = inCore ? bullLtf || (layers.volume && !bearLtf) : bullLtf;
    if (ok) {
      const plan = buildScalpPlan({
        side: "BUY",
        price,
        fib,
        frvp,
        atr: atr30,
        gexXau,
        regime,
      });
      if (plan.valid) {
        bias = "BUY";
        entryLow = plan.entryLow;
        entryHigh = plan.entryHigh;
        stop = plan.stop;
        tp1 = plan.tp1;
        tp2 = plan.tp2;
        tp3 = plan.tp3;
        slNote = plan.slNote;
        planValid = true;
      } else {
        reasons.push(`BUY setup rejected — ${plan.failReason}`);
      }
    }
  } else if (fib?.direction === "bearish" && inPremium && !blockedShort) {
    const ok = inCore ? bearLtf || (layers.volume && !bullLtf) : bearLtf;
    if (ok) {
      const plan = buildScalpPlan({
        side: "SELL",
        price,
        fib,
        frvp,
        atr: atr30,
        gexXau,
        regime,
      });
      if (plan.valid) {
        bias = "SELL";
        entryLow = plan.entryLow;
        entryHigh = plan.entryHigh;
        stop = plan.stop;
        tp1 = plan.tp1;
        tp2 = plan.tp2;
        tp3 = plan.tp3;
        slNote = plan.slNote;
        planValid = true;
      } else {
        reasons.push(`SELL setup rejected — ${plan.failReason}`);
      }
    }
  }

  if (blockedLong && bias === "BUY") {
    bias = "WAIT";
    planValid = false;
    reasons.push("Blocked under Call Wall");
  }
  if (blockedShort && bias === "SELL") {
    bias = "WAIT";
    planValid = false;
    reasons.push("Blocked above Put Wall");
  }

  if (bias === "WAIT") {
    if (!fib) reasons.push("WAIT — no valid impulse");
    else if (!layers.zone) reasons.push("WAIT — price outside 0.5–0.786 of active leg");
    else if (!bullLtf && !bearLtf) reasons.push("WAIT — no matching LTF confirmation");
  }

  let score = 0;
  if (layers.structure) score++;
  if (layers.zone) score++;
  if (layers.volume) score++;
  if (layers.ltf) score++;
  if (bias === "WAIT" && score > 2 && !layers.ltf) score = Math.min(score, 2);

  const midEntry =
    entryLow != null && entryHigh != null ? (entryLow + entryHigh) / 2 : null;
  const rr1 = midEntry != null && stop != null && tp1 != null ? rr(midEntry, stop, tp1) : null;
  const rr2 = midEntry != null && stop != null && tp2 != null ? rr(midEntry, stop, tp2) : null;
  const rr3 = midEntry != null && stop != null && tp3 != null ? rr(midEntry, stop, tp3) : null;

  return {
    bias,
    score,
    maxScore: 4,
    regime,
    price,
    gldPrice: gldPrice ?? null,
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
    planValid,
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
      ? "Fade Extremes (above Zero Gamma)"
      : r.regime === "TREND_EXPANSION"
        ? "Trend Expansion (below Zero Gamma)"
        : "Regime pending";

  const lines: string[] = [
    `*XAUUSD SCALP — FINAL BIAS: ${r.bias} (${r.score}/${r.maxScore})* ${emoji}`,
    ``,
    `*GEX Regime:* ${regimeLabel}`,
    `GLD $${f(r.gldPrice, 2)} · source *${r.gex.source}*${r.gex.note ? ` · ${r.gex.note}` : ""}`,
    `*GEX→XAU:* CW ${f(r.gexXau.callWall, 1)} · ZG ${f(r.gexXau.zeroGamma, 1)} · PW ${f(r.gexXau.putWall, 1)}`,
    ``,
  ];

  if (r.fib) {
    lines.push(
      `*Structure:* ${r.fib.direction} leg ${f(r.fib.swingLow, 1)}→${f(r.fib.swingHigh, 1)} (${f(r.fib.rangePts, 0)} pts)`,
    );
    lines.push(
      `Fib 0.5 ${f(r.fib.eq, 1)} · 0.618 ${f(r.fib.r618, 1)} · OTE ${f(r.fib.ote, 1)} · 0.786 ${f(r.fib.r786, 1)}`,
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

  if (r.bias !== "WAIT" && r.planValid && r.entryLow != null && r.entryHigh != null) {
    lines.push(`*SCALP PLAN — ${r.bias} XAUUSD*`);
    lines.push(`• *Entry:* ${f(r.entryLow, 1)} – ${f(r.entryHigh, 1)}`);
    lines.push(`• *SL:* ${f(r.stop, 1)}${r.slNote ? ` _(${r.slNote})_` : ""}`);
    lines.push(`• *TP1 (scalp):* ${f(r.tp1, 1)}${r.rr1 != null ? ` · R:R ${r.rr1.toFixed(2)}` : ""}`);
    lines.push(`• *TP2:* ${f(r.tp2, 1)}${r.rr2 != null ? ` · R:R ${r.rr2.toFixed(2)}` : ""}`);
    lines.push(`• *TP3 (runner):* ${f(r.tp3, 1)}${r.rr3 != null ? ` · R:R ${r.rr3.toFixed(2)}` : ""}`);
    lines.push(`_Take TP1, move SL to BE, trail runner._`);
  } else {
    lines.push(`*TRADE PLAN:* No valid scalp entry — *WAIT*`);
  }

  if (r.reasons.length) {
    lines.push(``);
    lines.push(`*Notes:* ${r.reasons.slice(0, 7).join(" · ")}`);
  }
  lines.push(``);
  lines.push(`_${new Date(r.at).toLocaleString("en-GB", { timeZone: "Africa/Nairobi" })} EAT · XAU ${f(r.price, 2)}_`);
  return lines.join("\n");
}

export function parseSetGexArgs(text: string): Partial<GexState> | { error: string } {
  const body = text.replace(/^\/setgex(@\w+)?/i, "").trim();
  if (!body) {
    return {
      error:
        "Usage (GLD levels):\n/setgex spot=180 zg=178 cw=185 pw=175 magnet=182\n\nunlock=1 clears manual lock",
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

logger.info("XAU confluence engine loaded (scalper plans)");

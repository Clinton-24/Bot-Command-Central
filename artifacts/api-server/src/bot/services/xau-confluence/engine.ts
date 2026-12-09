/**
 * XAUUSD multi-confluence trading bias engine
 * Layers: Structure+Fib, FRVP, GLD GEX (manual/auto), LTF CHoCH/FVG scoring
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
  source: "manual" | "auto" | "none";
  updatedAt: string | null;
  note?: string;
};

export type Candle = {
  t: number; // ms
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
};

export type FibLevels = {
  origin: number; // 1.0 invalidation side (impulse start)
  eq: number; // 0.5
  r618: number;
  ote: number; // 0.705
  r786: number;
  impulseEnd: number; // 0.0
  direction: "bullish" | "bearish";
  swingLow: number;
  swingHigh: number;
};

export type FrvpLevels = {
  poc: number;
  vah: number;
  val: number;
};

export type ConfluenceResult = {
  bias: Bias;
  score: number; // 0-4
  maxScore: 4;
  regime: GexRegime;
  price: number;
  gldPrice: number | null;
  ratio: number | null;
  fib: FibLevels | null;
  frvp: FrvpLevels | null;
  fvgCount: number;
  choch: "bullish" | "bearish" | null;
  gex: GexState;
  gexXau: {
    zeroGamma: number | null;
    callWall: number | null;
    putWall: number | null;
    magnet: number | null;
  };
  entry: number | null;
  stop: number | null;
  tp1: number | null;
  tp2: number | null;
  reasons: string[];
  layers: {
    structure: boolean;
    zone: boolean;
    volume: boolean;
    ltf: boolean;
  };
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
      return {
        gldSpot: null,
        zeroGamma: null,
        callWall: null,
        putWall: null,
        magnet: null,
        source: "none",
        updatedAt: null,
      };
    }
    return JSON.parse(raw) as GexState;
  } catch {
    return {
      gldSpot: null,
      zeroGamma: null,
      callWall: null,
      putWall: null,
      magnet: null,
      source: "none",
      updatedAt: null,
    };
  }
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

async function fetchYahooCandles(
  symbol: string,
  interval: string,
  range: string,
): Promise<Candle[]> {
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
      if (out.length < 20) throw new Error(`Yahoo ${symbol}: too few bars`);
      return out;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** Resample 1h → 4h buckets */
function resample4h(hourly: Candle[]): Candle[] {
  if (!hourly.length) return [];
  const buckets = new Map<number, Candle[]>();
  for (const c of hourly) {
    const d = new Date(c.t);
    const h = d.getUTCHours();
    const baseH = Math.floor(h / 4) * 4;
    const key = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), baseH);
    const arr = buckets.get(key) ?? [];
    arr.push(c);
    buckets.set(key, arr);
  }
  const keys = [...buckets.keys()].sort((a, b) => a - b);
  const out: Candle[] = [];
  for (const k of keys) {
    const bars = buckets.get(k)!;
    out.push({
      t: k,
      o: bars[0]!.o,
      h: Math.max(...bars.map((b) => b.h)),
      l: Math.min(...bars.map((b) => b.l)),
      c: bars[bars.length - 1]!.c,
      v: bars.reduce((s, b) => s + (b.v || 0), 0),
    });
  }
  return out;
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

function lastImpulseFib(candles: Candle[]): FibLevels | null {
  const swings = detectSwings(candles, 2, 2);
  if (swings.length < 2) return null;

  // Walk from the end: find last significant high + low pair forming impulse
  const recent = swings.slice(-12);
  let swingHigh: Swing | null = null;
  let swingLow: Swing | null = null;
  for (let i = recent.length - 1; i >= 0; i--) {
    const s = recent[i]!;
    if (!swingHigh && s.kind === "high") swingHigh = s;
    if (!swingLow && s.kind === "low") swingLow = s;
    if (swingHigh && swingLow) break;
  }
  if (!swingHigh || !swingLow) return null;

  const direction: "bullish" | "bearish" =
    swingHigh.i > swingLow.i ? "bullish" : "bearish";

  const high = Math.max(swingHigh.price, swingLow.price);
  const low = Math.min(swingHigh.price, swingLow.price);
  const range = high - low;
  if (range <= 0) return null;

  // Retracement measured from impulse end back toward origin
  // Bullish impulse (low→high): end=high, origin=low
  // Bearish impulse (high→low): end=low, origin=high
  const impulseEnd = direction === "bullish" ? high : low;
  const origin = direction === "bullish" ? low : high;

  const level = (r: number) =>
    direction === "bullish" ? impulseEnd - range * r : impulseEnd + range * r;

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
  if (width <= 0) return null;
  const vol = new Array(bins).fill(0) as number[];
  let total = 0;
  for (const c of candles) {
    const mid = (c.h + c.l + c.c) / 3;
    if (mid < low || mid > high) continue;
    let idx = Math.floor((mid - low) / width);
    if (idx >= bins) idx = bins - 1;
    if (idx < 0) idx = 0;
    const v = c.v > 0 ? c.v : Math.max(1, (c.h - c.l) * 100); // synthetic if volume missing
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
    } else {
      if (lo > 0) {
        lo--;
        acc += vol[lo]!;
      } else if (hi < bins - 1) {
        hi++;
        acc += vol[hi]!;
      } else break;
    }
  }
  const center = (i: number) => low + (i + 0.5) * width;
  return {
    poc: center(pocIdx),
    val: low + lo * width,
    vah: low + (hi + 1) * width,
  };
}

function detectFvgs(candles: Candle[]): { bull: number; bear: number; nearBull: boolean; nearBear: boolean } {
  let bull = 0;
  let bear = 0;
  const price = candles[candles.length - 1]!.c;
  let nearBull = false;
  let nearBear = false;
  for (let i = 2; i < candles.length; i++) {
    // Bullish FVG: gap between high[i-2] and low[i]
    if (candles[i]!.l > candles[i - 2]!.h) {
      bull++;
      const top = candles[i]!.l;
      const bot = candles[i - 2]!.h;
      if (price >= bot * 0.998 && price <= top * 1.002) nearBull = true;
    }
    // Bearish FVG
    if (candles[i]!.h < candles[i - 2]!.l) {
      bear++;
      const top = candles[i - 2]!.l;
      const bot = candles[i]!.h;
      if (price >= bot * 0.998 && price <= top * 1.002) nearBear = true;
    }
  }
  return { bull, bear, nearBull, nearBear };
}

function detectChoch(candles: Candle[]): "bullish" | "bearish" | null {
  const swings = detectSwings(candles, 2, 2);
  if (swings.length < 3) return null;
  const price = candles[candles.length - 1]!.c;
  const last = swings[swings.length - 1]!;
  const prevOpp = [...swings]
    .reverse()
    .find((s) => s.kind !== last.kind && s.i < last.i);
  if (!prevOpp) return null;
  // Recent break of structure
  const look = candles.slice(-6);
  if (last.kind === "low" && look.some((c) => c.c > prevOpp.price) && price > prevOpp.price) {
    return "bullish"; // broke last high after low → bullish CHoCH/BOS
  }
  if (last.kind === "high" && look.some((c) => c.c < prevOpp.price) && price < prevOpp.price) {
    return "bearish";
  }
  // Rejection wicks near last swing
  const lastBar = candles[candles.length - 1]!;
  const body = Math.abs(lastBar.c - lastBar.o);
  const upper = lastBar.h - Math.max(lastBar.c, lastBar.o);
  const lower = Math.min(lastBar.c, lastBar.o) - lastBar.l;
  if (lower > body * 1.5 && lower > upper) return "bullish";
  if (upper > body * 1.5 && upper > lower) return "bearish";
  return null;
}

function nearLevel(price: number, level: number, tolPct = 0.15): boolean {
  return Math.abs(price - level) / level <= tolPct / 100;
}

function inBand(price: number, a: number, b: number): boolean {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return price >= lo && price <= hi;
}

/** Optional crude auto GEX from GLD price context (walls unknown without chain) */
async function tryAutoGexHints(): Promise<Partial<GexState> | null> {
  // Full options chain GEX needs paid API; keep hook for future.
  // Manual /setgex is primary. Auto only refreshes GLD spot.
  try {
    const gld = await fetchYahooCandles("GLD", "1d", "5d");
    const last = gld[gld.length - 1]!;
    return { gldSpot: last.c, source: "auto" };
  } catch {
    return null;
  }
}

export async function runXauConfluenceAnalysis(): Promise<ConfluenceResult> {
  const reasons: string[] = [];
  const layers = { structure: false, zone: false, volume: false, ltf: false };

  const [m30, h1] = await Promise.all([
    fetchYahooCandles("GC=F", "30m", "10d"),
    fetchYahooCandles("GC=F", "60m", "60d"),
  ]);
  const h4 = resample4h(h1);
  const price = m30[m30.length - 1]!.c;

  let gex = await loadGexState();
  // Refresh GLD spot if missing or stale auto
  const auto = await tryAutoGexHints();
  if (auto?.gldSpot != null) {
    if (gex.source === "none" || gex.gldSpot == null) {
      gex = {
        ...gex,
        gldSpot: auto.gldSpot,
        source: gex.source === "manual" ? "manual" : "auto",
        updatedAt: gex.updatedAt ?? new Date().toISOString(),
      };
    } else if (gex.source !== "manual") {
      gex = { ...gex, gldSpot: auto.gldSpot };
    }
  }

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

  const convert = (gldLevel: number | null): number | null => {
    if (gldLevel == null || ratio == null) return null;
    return gldLevel * ratio;
  };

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
      reasons.push(`Price above Zero Gamma (${gexXau.zeroGamma.toFixed(1)}) → fade extremes`);
    } else {
      regime = "TREND_EXPANSION";
      reasons.push(`Price below Zero Gamma (${gexXau.zeroGamma.toFixed(1)}) → trend expansion`);
    }
  } else {
    reasons.push("GEX Zero Gamma not set — use /setgex (manual preferred)");
  }

  // HTF structure on 4H
  const fib = lastImpulseFib(h4.length >= 30 ? h4 : h1);
  if (fib) {
    layers.structure = true;
    reasons.push(`HTF impulse ${fib.direction} · range ${fib.swingLow.toFixed(1)}–${fib.swingHigh.toFixed(1)}`);
  } else {
    reasons.push("No clear HTF swing impulse");
  }

  const frvp = fib
    ? computeFrvp(h4.length >= 20 ? h4 : h1, fib.swingLow, fib.swingHigh)
    : null;
  if (frvp) {
    reasons.push(`FRVP POC ${frvp.poc.toFixed(1)} · VAL ${frvp.val.toFixed(1)} · VAH ${frvp.vah.toFixed(1)}`);
  }

  const fvg = detectFvgs(m30);
  const choch = detectChoch(m30);

  // Zone: 0.5–0.705 core (0.786 buffer)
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

  // Volume confluence
  if (frvp) {
    if (nearLevel(price, frvp.poc, 0.12) || nearLevel(price, frvp.val, 0.12) || nearLevel(price, frvp.vah, 0.12)) {
      layers.volume = true;
    }
  }

  // LTF confirmation
  if (choch === "bullish" || fvg.nearBull) layers.ltf = true;
  if (choch === "bearish" || fvg.nearBear) layers.ltf = true;
  if (choch) reasons.push(`LTF ${choch} CHoCH/rejection`);
  if (fvg.nearBull) reasons.push("Near bullish FVG");
  if (fvg.nearBear) reasons.push("Near bearish FVG");

  // GEX wall blockers
  const blockedLong =
    gexXau.callWall != null && price >= gexXau.callWall * 0.998 && price <= gexXau.callWall * 1.004;
  const blockedShort =
    gexXau.putWall != null && price <= gexXau.putWall * 1.002 && price >= gexXau.putWall * 0.996;

  let bias: Bias = "WAIT";
  let entry: number | null = null;
  let stop: number | null = null;
  let tp1: number | null = null;
  let tp2: number | null = null;

  if (fib?.direction === "bullish" && (inDiscount || inDeep) && !blockedLong) {
    const ltfOk = choch === "bullish" || fvg.nearBull || (layers.volume && choch !== "bearish");
    if (ltfOk || layers.volume) {
      bias = "BUY";
      entry = price;
      stop = Math.min(fib.r786, fib.origin) - (fib.swingHigh - fib.swingLow) * 0.05;
      tp1 = fib.eq;
      tp2 = fib.impulseEnd;
      if (regime === "MEAN_REVERSION" && frvp) {
        tp1 = frvp.poc;
        tp2 = frvp.vah;
      }
    }
  } else if (fib?.direction === "bearish" && (inPremium || inDeep) && !blockedShort) {
    const ltfOk = choch === "bearish" || fvg.nearBear || (layers.volume && choch !== "bullish");
    if (ltfOk || layers.volume) {
      bias = "SELL";
      entry = price;
      stop = Math.max(fib.r786, fib.origin) + (fib.swingHigh - fib.swingLow) * 0.05;
      tp1 = fib.eq;
      tp2 = fib.impulseEnd;
      if (regime === "MEAN_REVERSION" && frvp) {
        tp1 = frvp.poc;
        tp2 = frvp.val;
      }
    }
  }

  if (blockedLong && bias === "BUY") {
    bias = "WAIT";
    reasons.push("Blocked by Call Wall overhead");
  }
  if (blockedShort && bias === "SELL") {
    bias = "WAIT";
    reasons.push("Blocked by Put Wall underneath");
  }

  if (bias === "WAIT") {
    if (!layers.zone) reasons.push("Price outside 0.5–0.786 reaction zone");
    if (!layers.ltf) reasons.push("No clear LTF CHoCH/rejection");
  }

  // Score 0–4
  let score = 0;
  if (layers.structure) score++;
  if (layers.zone) score++;
  if (layers.volume) score++;
  if (layers.ltf && (bias === "BUY" || bias === "SELL" || choch != null)) score++;
  // Require directional bias for full credit on LTF already counted; if WAIT but all technical layers, cap at 2
  if (bias === "WAIT" && score > 2 && !layers.ltf) score = Math.min(score, 2);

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
    fvgCount: fvg.bull + fvg.bear,
    choch,
    gex,
    gexXau,
    entry,
    stop,
    tp1,
    tp2,
    reasons,
    layers,
    at: new Date().toISOString(),
  };
}

export function formatConfluenceMessage(r: ConfluenceResult): string {
  const biasEmoji = r.bias === "BUY" ? "🟢" : r.bias === "SELL" ? "🔴" : "⚪";
  const lines: string[] = [
    `🥇 *XAUUSD BIAS ENGINE*`,
    `━━━━━━━━━━━━━━━━━━`,
    ``,
    `${biasEmoji} *Bias:* ${r.bias}   ·   *Score:* ${r.score}/${r.maxScore}`,
    `*Regime:* ${r.regime.replace(/_/g, " ")}`,
    `*Spot:* ${r.price.toFixed(2)}${r.gldPrice != null ? `  ·  GLD ${r.gldPrice.toFixed(2)}` : ""}`,
    r.ratio != null ? `*XAU/GLD ratio:* ${r.ratio.toFixed(4)}` : "",
    ``,
  ];

  if (r.fib) {
    lines.push(`*Structure (${r.fib.direction})*`);
    lines.push(`· Swing ${r.fib.swingLow.toFixed(1)} → ${r.fib.swingHigh.toFixed(1)}`);
    lines.push(
      `· EQ 0.5 ${r.fib.eq.toFixed(1)} · 0.618 ${r.fib.r618.toFixed(1)} · OTE 0.705 ${r.fib.ote.toFixed(1)} · 0.786 ${r.fib.r786.toFixed(1)}`,
    );
    lines.push(`· Origin 1.0 ${r.fib.origin.toFixed(1)} · End ${r.fib.impulseEnd.toFixed(1)}`);
    lines.push(``);
  }

  if (r.frvp) {
    lines.push(`*FRVP*  VAL ${r.frvp.val.toFixed(1)} · POC ${r.frvp.poc.toFixed(1)} · VAH ${r.frvp.vah.toFixed(1)}`);
    lines.push(``);
  }

  lines.push(`*GEX → XAU*`);
  lines.push(
    `· ZG ${r.gexXau.zeroGamma != null ? r.gexXau.zeroGamma.toFixed(1) : "—"}` +
      ` · CW ${r.gexXau.callWall != null ? r.gexXau.callWall.toFixed(1) : "—"}` +
      ` · PW ${r.gexXau.putWall != null ? r.gexXau.putWall.toFixed(1) : "—"}` +
      (r.gexXau.magnet != null ? ` · Mag ${r.gexXau.magnet.toFixed(1)}` : ""),
  );
  lines.push(`_GEX source: ${r.gex.source}${r.gex.updatedAt ? ` · ${r.gex.updatedAt.slice(0, 16)}` : ""}_`);
  lines.push(``);

  lines.push(`*Layers*  S:${r.layers.structure ? "✅" : "❌"} Z:${r.layers.zone ? "✅" : "❌"} V:${r.layers.volume ? "✅" : "❌"} LTF:${r.layers.ltf ? "✅" : "❌"}`);
  if (r.choch) lines.push(`*CHoCH:* ${r.choch}`);
  lines.push(``);

  if (r.bias !== "WAIT" && r.entry != null) {
    lines.push(`*Plan*`);
    lines.push(`· Entry ${r.entry.toFixed(1)}`);
    if (r.stop != null) lines.push(`· SL ${r.stop.toFixed(1)}`);
    if (r.tp1 != null) lines.push(`· TP1 ${r.tp1.toFixed(1)}`);
    if (r.tp2 != null) lines.push(`· TP2 ${r.tp2.toFixed(1)}`);
    lines.push(``);
  }

  if (r.reasons.length) {
    lines.push(`*Notes*`);
    for (const note of r.reasons.slice(0, 6)) lines.push(`· ${note}`);
  }

  lines.push(``);
  lines.push(`_${new Date(r.at).toLocaleString("en-GB", { timeZone: "Africa/Nairobi" })} EAT_`);
  return lines.filter((l) => l !== undefined).join("\n");
}

export function parseSetGexArgs(text: string): Partial<GexState> | { error: string } {
  // /setgex spot=180 zg=178 cw=185 pw=175 magnet=182
  const body = text.replace(/^\/setgex(@\w+)?/i, "").trim();
  if (!body) {
    return {
      error:
        "Usage:\n/setgex spot=180 zg=178 cw=185 pw=175 magnet=182\n\nValues are *GLD* levels (not XAU).",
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
  for (const part of body.split(/[\s,]+/)) {
    const m = part.match(/^([a-zA-Z_]+)=([0-9]+(?:\.[0-9]+)?)$/);
    if (!m) continue;
    const key = map[m[1]!.toLowerCase()];
    if (!key) continue;
    const val = Number(m[2]);
    if (!Number.isFinite(val)) continue;
    (out as Record<string, number | null>)[key] = val;
  }
  if (Object.keys(out).length === 0) {
    return { error: "No valid keys. Example: /setgex spot=180 zg=178 cw=185 pw=175" };
  }
  return out;
}

logger.info("XAU confluence engine module loaded");

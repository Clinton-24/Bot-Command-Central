/**
 * Options volatility engine — IV/RV regime + full strategy pack suggestions.
 * Educational structures only. Integrates GEX + optional XAU bias context.
 */
import { logger } from "../../../lib/logger";
import { resolveGexState, type GexState } from "../xau-confluence/gex";
import { bsGreeks, type Greeks } from "./bs";
import { loadVolManual } from "./state";

const YAHOO_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

export type VolRegime =
  | "CHEAP_VOL_EXPANSION"
  | "RICH_VOL_MEAN_REVERSION"
  | "NEUTRAL_VOL"
  | "UNKNOWN";

export type StrategyId =
  | "long_straddle"
  | "long_strangle"
  | "short_straddle"
  | "short_strangle"
  | "backspread_call"
  | "backspread_put"
  | "ratio_vertical_call"
  | "ratio_vertical_put"
  | "long_butterfly"
  | "long_calendar"
  | "short_calendar"
  | "bull_call_vertical"
  | "bear_put_vertical"
  | "bull_put_credit"
  | "bear_call_credit"
  | "stand_aside";

export type StrategySuggestion = {
  id: StrategyId;
  name: string;
  bias: "long_vol" | "short_vol" | "directional" | "neutral";
  structure: string;
  why: string;
  risks: string;
  greeksHint: string;
  priority: number;
};

export type VolSnapshot = {
  symbol: string;
  spot: number;
  hv20: number | null;
  hv60: number | null;
  ivAtm: number | null;
  ivSource: "manual" | "chain" | "proxy_hv" | "none";
  ivRank: number | null;
  regime: VolRegime;
  r: number;
  gex: GexState;
  greeksAtm: { call: Greeks; put: Greeks } | null;
  daysToExpiry: number;
  strategies: StrategySuggestion[];
  notes: string[];
  at: string;
};

async function fetchYahooChart(
  symbol: string,
  range = "6mo",
  interval = "1d",
): Promise<{ t: number; c: number }[]> {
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
      if (!res.ok) throw new Error(`Yahoo ${symbol} HTTP ${res.status}`);
      const data = (await res.json()) as {
        chart?: {
          result?: Array<{
            timestamp?: number[];
            indicators?: { quote?: Array<{ close?: Array<number | null> }> };
          }>;
        };
      };
      const result = data.chart?.result?.[0];
      const ts = result?.timestamp ?? [];
      const closes = result?.indicators?.quote?.[0]?.close ?? [];
      const out: { t: number; c: number }[] = [];
      for (let i = 0; i < ts.length; i++) {
        const c = closes[i];
        if (c == null || !Number.isFinite(c)) continue;
        out.push({ t: ts[i]! * 1000, c });
      }
      if (out.length < 25) throw new Error(`Yahoo ${symbol}: too few closes`);
      return out;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function histVol(closes: number[], window: number): number | null {
  if (closes.length < window + 1) return null;
  const rets: number[] = [];
  for (let i = closes.length - window; i < closes.length; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 10) return null;
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  let v = 0;
  for (const x of rets) v += (x - mean) ** 2;
  const std = Math.sqrt(v / (rets.length - 1));
  return std * Math.sqrt(252);
}

async function tryYahooAtmIv(symbol: string, spot: number): Promise<number | null> {
  try {
    const url = `https://query2.finance.yahoo.com/v7/finance/options/${encodeURIComponent(symbol)}`;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(15_000),
      headers: { "User-Agent": YAHOO_UA, Accept: "application/json" },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      optionChain?: {
        result?: Array<{
          options?: Array<{
            calls?: Array<{ strike?: number; impliedVolatility?: number }>;
            puts?: Array<{ strike?: number; impliedVolatility?: number }>;
          }>;
        }>;
      };
    };
    const opt = data.optionChain?.result?.[0]?.options?.[0];
    if (!opt) return null;
    const pool = [...(opt.calls ?? []), ...(opt.puts ?? [])].filter(
      (x) => x.impliedVolatility != null && x.strike != null,
    );
    if (!pool.length) return null;
    pool.sort((a, b) => Math.abs((a.strike ?? 0) - spot) - Math.abs((b.strike ?? 0) - spot));
    const iv = pool[0]!.impliedVolatility!;
    if (!Number.isFinite(iv) || iv <= 0) return null;
    return iv > 3 ? iv / 100 : iv;
  } catch {
    return null;
  }
}

function ivRankApprox(iv: number | null, hv20: number | null, hv60: number | null): number | null {
  if (iv == null) return null;
  const lo = Math.min(hv20 ?? iv, hv60 ?? iv, iv * 0.7);
  const hi = Math.max(hv20 ?? iv, hv60 ?? iv, iv * 1.35);
  if (hi <= lo) return 50;
  return Math.max(0, Math.min(100, ((iv - lo) / (hi - lo)) * 100));
}

function classifyRegime(ivRank: number | null, iv: number | null, hv20: number | null): VolRegime {
  if (iv == null && hv20 == null) return "UNKNOWN";
  if (ivRank != null) {
    if (ivRank >= 70) return "RICH_VOL_MEAN_REVERSION";
    if (ivRank <= 30) return "CHEAP_VOL_EXPANSION";
    return "NEUTRAL_VOL";
  }
  if (iv != null && hv20 != null) {
    if (iv > hv20 * 1.2) return "RICH_VOL_MEAN_REVERSION";
    if (iv < hv20 * 0.9) return "CHEAP_VOL_EXPANSION";
  }
  return "NEUTRAL_VOL";
}

function buildStrategies(ctx: {
  regime: VolRegime;
  ivRank: number | null;
  gex: GexState;
  xauBias?: "BUY" | "SELL" | "WAIT" | null;
  term: "contango" | "backwardation" | "flat" | "unknown";
}): StrategySuggestion[] {
  const out: StrategySuggestion[] = [];
  const rich = ctx.regime === "RICH_VOL_MEAN_REVERSION";
  const cheap = ctx.regime === "CHEAP_VOL_EXPANSION";
  const pin = ctx.gex.source !== "none" && ctx.gex.magnet != null && ctx.gex.zeroGamma != null;

  if (cheap) {
    out.push({
      id: "long_straddle",
      name: "Long ATM Straddle",
      bias: "long_vol",
      structure: "Buy ATM call + buy ATM put (same expiry)",
      why: "IV looks cheap vs recent realized — benefit from expansion / large move",
      risks: "Theta bleed if market goes quiet; needs movement or IV rise",
      greeksHint: "Δ≈0 · Γ+ · Θ− · ν+",
      priority: 1,
    });
    out.push({
      id: "long_strangle",
      name: "Long OTM Strangle",
      bias: "long_vol",
      structure: "Buy OTM call + buy OTM put",
      why: "Cheaper debit than straddle; needs a bigger move",
      risks: "Higher break-evens; still long theta risk",
      greeksHint: "Δ≈0 · Γ+ · Θ− · ν+",
      priority: 2,
    });
    out.push({
      id: "backspread_call",
      name: "Call Backspread (1×2)",
      bias: "long_vol",
      structure: "Sell 1 closer call / buy 2 higher OTM calls",
      why: "Low debit long-vol; profits from sharp upside expansion",
      risks: "Max pain if underlying grinds to short strike",
      greeksHint: "Δ≈0→+ · Γ+ · ν+",
      priority: 3,
    });
    out.push({
      id: "backspread_put",
      name: "Put Backspread (1×2)",
      bias: "long_vol",
      structure: "Sell 1 closer put / buy 2 lower OTM puts",
      why: "Sharp downside expansion long-vol expression",
      risks: "Grind to short put strike hurts",
      greeksHint: "Δ≈0→− · Γ+ · ν+",
      priority: 4,
    });
  }

  if (rich) {
    out.push({
      id: "short_strangle",
      name: "Short OTM Strangle",
      bias: "short_vol",
      structure: "Sell OTM call + sell OTM put (same expiry)",
      why: "IV rich — collect premium if range holds / IV crushes",
      risks: "Undefined risk on gaps; size small; prefer defined-risk spreads",
      greeksHint: "Δ≈0 · Γ− · Θ+ · ν−",
      priority: 1,
    });
    out.push({
      id: "ratio_vertical_call",
      name: "Call Ratio Vertical",
      bias: "short_vol",
      structure: "Buy 1 lower call / sell 2 higher calls",
      why: "Short extra vega/gamma above; wants stable or mild drift",
      risks: "Upside blow-through is the danger zone",
      greeksHint: "Δ≈0 · Γ− · Θ+ · ν−",
      priority: 2,
    });
    out.push({
      id: "ratio_vertical_put",
      name: "Put Ratio Vertical",
      bias: "short_vol",
      structure: "Buy 1 higher put / sell 2 lower puts",
      why: "Short-vol structure with downside ratio risk",
      risks: "Crash through short puts",
      greeksHint: "Δ≈0 · Γ− · Θ+ · ν−",
      priority: 3,
    });
    out.push({
      id: "long_butterfly",
      name: "Long Butterfly",
      bias: "short_vol",
      structure: "1×2×1 body at expected pin (calls or puts)",
      why: "Defined-risk short-vol around a magnet / mid range",
      risks: "Needs pinning near body; limited reward",
      greeksHint: "Δ≈0 · Γ− · Θ+ · ν−",
      priority: pin ? 1 : 4,
    });
    out.push({
      id: "short_straddle",
      name: "Short ATM Straddle (advanced)",
      bias: "short_vol",
      structure: "Sell ATM call + sell ATM put",
      why: "Maximum theta when IV elevated and pin expected",
      risks: "Highest gap risk — strict size only",
      greeksHint: "Δ≈0 · Γ−− · Θ++ · ν−−",
      priority: 5,
    });
  }

  if (ctx.term === "backwardation") {
    out.push({
      id: "long_calendar",
      name: "Long Calendar / Time Spread",
      bias: "neutral",
      structure: "Sell near-term / buy longer-term same strike",
      why: "Near IV rich vs far — time decay differential",
      risks: "Underlying jump can hurt",
      greeksHint: "Δ≈0 · Θ+ (near) · ν mixed",
      priority: rich ? 2 : 3,
    });
  } else if (ctx.term === "contango") {
    out.push({
      id: "short_calendar",
      name: "Short Calendar (advanced)",
      bias: "neutral",
      structure: "Buy near / sell far same strike",
      why: "Far richer or expect near expansion vs far",
      risks: "Complex; monitor greeks",
      greeksHint: "Δ≈0 · Θ− · ν mixed",
      priority: 4,
    });
  }

  if (ctx.xauBias === "BUY") {
    out.push({
      id: "bull_call_vertical",
      name: "Bull Call Vertical",
      bias: "directional",
      structure: "Buy lower call / sell higher call",
      why: "Bullish defined risk; pairs with XAU BUY bias",
      risks: "Needs upside; flat/down loses",
      greeksHint: "Δ+ · Γ mixed · Θ mixed · ν mixed",
      priority: cheap ? 2 : 3,
    });
    out.push({
      id: "bull_put_credit",
      name: "Bull Put Credit Spread",
      bias: "directional",
      structure: "Sell higher put / buy lower put",
      why: "Bullish + short-vol tilt when puts elevated",
      risks: "Downside gap through short put",
      greeksHint: "Δ+ · Γ− · Θ+ · ν−",
      priority: rich ? 2 : 4,
    });
  } else if (ctx.xauBias === "SELL") {
    out.push({
      id: "bear_put_vertical",
      name: "Bear Put Vertical",
      bias: "directional",
      structure: "Buy higher put / sell lower put",
      why: "Bearish defined risk; pairs with XAU SELL bias",
      risks: "Needs downside",
      greeksHint: "Δ− · Γ mixed · Θ mixed · ν mixed",
      priority: cheap ? 2 : 3,
    });
    out.push({
      id: "bear_call_credit",
      name: "Bear Call Credit Spread",
      bias: "directional",
      structure: "Sell lower call / buy higher call",
      why: "Bearish + short vol when calls rich",
      risks: "Upside squeeze through short call",
      greeksHint: "Δ− · Γ− · Θ+ · ν−",
      priority: rich ? 2 : 4,
    });
  }

  if (!out.length) {
    out.push({
      id: "stand_aside",
      name: "Stand Aside / WAIT",
      bias: "neutral",
      structure: "No new vol structure",
      why: "Regime unclear — protect capital",
      risks: "FOMO from forcing a trade",
      greeksHint: "—",
      priority: 1,
    });
  }

  out.sort((a, b) => a.priority - b.priority);
  const seen = new Set<string>();
  return out.filter((s) => {
    if (seen.has(s.id)) return false;
    seen.add(s.id);
    return true;
  });
}

export async function runVolAnalysis(opts?: {
  symbol?: string;
  xauBias?: "BUY" | "SELL" | "WAIT" | null;
}): Promise<VolSnapshot> {
  const symbol = opts?.symbol ?? "GLD";
  const notes: string[] = [];
  const manual = await loadVolManual();
  const gex = await resolveGexState();

  let spot = gex.gldSpot ?? 0;
  let closes: number[] = [];
  try {
    const bars = await fetchYahooChart(symbol, "6mo", "1d");
    closes = bars.map((b) => b.c);
    spot = closes[closes.length - 1] ?? spot;
  } catch (err) {
    notes.push(`Price history limited: ${err instanceof Error ? err.message : String(err)}`);
    if (!(spot > 0)) {
      try {
        const bars = await fetchYahooChart("GC=F", "3mo", "1d");
        closes = bars.map((b) => b.c);
        spot = closes[closes.length - 1] ?? 0;
        notes.push("Using GC=F proxy for realized vol");
      } catch (err2) {
        notes.push(`GC=F failed: ${err2 instanceof Error ? err2.message : String(err2)}`);
      }
    }
  }

  const hv20 = histVol(closes, 20);
  const hv60 = histVol(closes, 60);

  let ivAtm: number | null = manual.ivAtm;
  let ivSource: VolSnapshot["ivSource"] = manual.ivAtm != null ? "manual" : "none";

  if (ivAtm == null) {
    const chainIv = await tryYahooAtmIv(symbol, spot || 180);
    if (chainIv != null) {
      ivAtm = chainIv;
      ivSource = "chain";
    }
  }
  if (ivAtm == null && hv20 != null) {
    ivAtm = hv20;
    ivSource = "proxy_hv";
    notes.push("IV proxied from HV20 — set /setiv atm=XX for true implied");
  }

  const r = manual.r ?? 0.05;
  const ivRank = ivRankApprox(ivAtm, hv20, hv60);
  const regime = classifyRegime(ivRank, ivAtm, hv20);

  let term: "contango" | "backwardation" | "flat" | "unknown" = "unknown";
  if (manual.ivNear != null && manual.ivFar != null) {
    if (manual.ivNear > manual.ivFar * 1.05) term = "backwardation";
    else if (manual.ivFar > manual.ivNear * 1.05) term = "contango";
    else term = "flat";
  }

  const daysToExpiry = 30;
  const T = daysToExpiry / 365;
  let greeksAtm: VolSnapshot["greeksAtm"] = null;
  if (spot > 0 && ivAtm != null) {
    const K = Math.round(spot);
    greeksAtm = {
      call: bsGreeks({ type: "call", S: spot, K, T, r, sigma: ivAtm }),
      put: bsGreeks({ type: "put", S: spot, K, T, r, sigma: ivAtm }),
    };
  }

  if (gex.source === "proxy" || gex.source === "cached") {
    notes.push(`GEX ${gex.source} — treat walls as approximate`);
  }
  if (regime === "RICH_VOL_MEAN_REVERSION") notes.push("Prefer defined-risk short-vol structures");
  if (regime === "CHEAP_VOL_EXPANSION") notes.push("Prefer long-vol / expansion structures");

  const strategies = buildStrategies({
    regime,
    ivRank,
    gex,
    xauBias: opts?.xauBias ?? null,
    term,
  });

  return {
    symbol,
    spot,
    hv20,
    hv60,
    ivAtm,
    ivSource,
    ivRank,
    regime,
    r,
    gex,
    greeksAtm,
    daysToExpiry,
    strategies,
    notes,
    at: new Date().toISOString(),
  };
}

function pct(x: number | null, d = 1): string {
  if (x == null || !Number.isFinite(x)) return "—";
  return `${(x * 100).toFixed(d)}%`;
}

function n(x: number | null, d = 2): string {
  if (x == null || !Number.isFinite(x)) return "—";
  return x.toFixed(d);
}

export function formatVolCard(s: VolSnapshot): string {
  const regimeLabel =
    s.regime === "CHEAP_VOL_EXPANSION"
      ? "🟢 CHEAP VOL — expansion bias"
      : s.regime === "RICH_VOL_MEAN_REVERSION"
        ? "🔴 RICH VOL — mean-reversion / short-vol bias"
        : s.regime === "NEUTRAL_VOL"
          ? "⚪ NEUTRAL VOL"
          : "❓ VOL UNKNOWN";

  const lines: string[] = [
    `*OPTIONS / VOL DESK — ${s.symbol}*`,
    `━━━━━━━━━━━━━━━━━━`,
    `Spot *${n(s.spot, 2)}* · IV ATM *${pct(s.ivAtm)}* _(source ${s.ivSource})_`,
    `HV20 *${pct(s.hv20)}* · HV60 *${pct(s.hv60)}* · IV Rank *${s.ivRank != null ? s.ivRank.toFixed(0) : "—"}*`,
    `Regime: *${regimeLabel}*`,
    `GEX: ${s.gex.source} · ZG ${n(s.gex.zeroGamma, 2)} · CW ${n(s.gex.callWall, 2)} · PW ${n(s.gex.putWall, 2)}`,
    ``,
  ];

  if (s.greeksAtm) {
    const c = s.greeksAtm.call;
    const p = s.greeksAtm.put;
    lines.push(`*ATM Greeks* (~${s.daysToExpiry}d, K≈spot)`);
    lines.push(`Call Δ ${n(c.delta, 3)} · Γ ${n(c.gamma, 4)} · Θ ${n(c.theta, 3)} · ν ${n(c.vega, 3)}`);
    lines.push(`Put  Δ ${n(p.delta, 3)} · Γ ${n(p.gamma, 4)} · Θ ${n(p.theta, 3)} · ν ${n(p.vega, 3)}`);
    lines.push(``);
  }

  lines.push(`*Top structures*`);
  for (const st of s.strategies.slice(0, 5)) {
    lines.push(`*${st.priority}. ${st.name}* (${st.bias})`);
    lines.push(`• ${st.structure}`);
    lines.push(`• Why: ${st.why}`);
    lines.push(`• Risk: ${st.risks}`);
    lines.push(`• Greeks: ${st.greeksHint}`);
    lines.push(``);
  }

  if (s.notes.length) lines.push(`*Notes:* ${s.notes.slice(0, 5).join(" · ")}`);
  lines.push(``);
  lines.push(
    `_${new Date(s.at).toLocaleString("en-GB", { timeZone: "Africa/Nairobi" })} EAT · Educational only_`,
  );
  return lines.join("\n");
}

export function formatGreeksCard(s: VolSnapshot): string {
  if (!s.greeksAtm || !(s.spot > 0) || s.ivAtm == null) {
    return (
      `*GREEKS*\n━━━━━━━━━━━━━━━━━━\n` +
      `Need spot + IV. Try /vol or owner /setiv atm=18\n` +
      `IV source: ${s.ivSource}`
    );
  }
  const strikes = [-0.05, -0.02, 0, 0.02, 0.05].map((pctMove) => Math.round(s.spot * (1 + pctMove)));
  const T = s.daysToExpiry / 365;
  const lines = [
    `*GREEKS BOARD — ${s.symbol}*`,
    `Spot ${n(s.spot, 2)} · σ ${pct(s.ivAtm)} · T ${s.daysToExpiry}d · r ${pct(s.r, 2)}`,
    ``,
  ];
  for (const K of strikes) {
    const c = bsGreeks({ type: "call", S: s.spot, K, T, r: s.r, sigma: s.ivAtm });
    const p = bsGreeks({ type: "put", S: s.spot, K, T, r: s.r, sigma: s.ivAtm });
    lines.push(`*K ${K}*`);
    lines.push(
      `C Δ${n(c.delta, 2)} Γ${n(c.gamma, 4)} Θ${n(c.theta, 3)} ν${n(c.vega, 2)} · mid~${n(c.price, 2)}`,
    );
    lines.push(
      `P Δ${n(p.delta, 2)} Γ${n(p.gamma, 4)} Θ${n(p.theta, 3)} ν${n(p.vega, 2)} · mid~${n(p.price, 2)}`,
    );
  }
  lines.push(``);
  lines.push(`_Model estimates only — not live exchange marks._`);
  return lines.join("\n");
}

export function formatSpreadCard(s: VolSnapshot): string {
  const top = s.strategies.filter((x) => x.id !== "stand_aside").slice(0, 6);
  const lines = [
    `*SPREAD MENU — ${s.symbol}*`,
    `Regime: ${s.regime} · IV Rank ${s.ivRank != null ? s.ivRank.toFixed(0) : "—"}`,
    ``,
  ];
  if (!top.length) lines.push(`No active spread suggestions — WAIT.`);
  for (const st of top) {
    lines.push(`*${st.name}*`);
    lines.push(`${st.structure}`);
    lines.push(`Why: ${st.why}`);
    lines.push(`Risk: ${st.risks}`);
    lines.push(``);
  }
  lines.push(`_Use defined risk. Size from worst-case, not hope._`);
  return lines.join("\n");
}

export function formatIvCard(s: VolSnapshot): string {
  return (
    `*IV SNAPSHOT — ${s.symbol}*\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `IV ATM: *${pct(s.ivAtm)}* (${s.ivSource})\n` +
    `HV20: *${pct(s.hv20)}* · HV60: *${pct(s.hv60)}*\n` +
    `IV Rank: *${s.ivRank != null ? s.ivRank.toFixed(0) : "—"}*\n` +
    `Regime: *${s.regime}*\n\n` +
    `Owner override: /setiv atm=18 near=20 far=16\n` +
    `_Not financial advice._`
  );
}

/**
 * VIX Fear / Greed market regime monitor
 * F&G classification + action based on VIX + F&G + actual asset day moves
 */
import { eq, and, or } from "drizzle-orm";
import { db, accessTable } from "@workspace/db";
import type { MyBot } from "../index";
import { logger } from "../../lib/logger";
import {
  startMarketStreams,
  mergeLiveIntoQuotes,
  getLiveQuotes,
  marketStreamStatus,
  type ImpulseEvent,
} from "./market-stream";

type Mode =
  | "CASH_PANIC"
  | "PANIC_RISK_OFF"
  | "CAUTION"
  | "NEUTRAL"
  | "GREED_RISK_ON"
  | "UNKNOWN";

type Quote = {
  symbol: string;
  label: string;
  price: number;
  changePct24h: number | null;
};

type Snapshot = {
  at: Date;
  quotes: Record<string, Quote>;
  vix: number | null;
  fearGreed: number | null;
  fearGreedSource: string;
  fearGreedLabel: string;
  mode: Mode;
  valid: boolean;
  missing: string[];
  liveSources: string[];
};

const SYMBOLS: Array<{ yahoo: string; key: string; label: string }> = [
  { yahoo: "^VIX", key: "VIX", label: "VIX" },
  { yahoo: "^GSPC", key: "SPX", label: "S&P 500" },
  { yahoo: "GC=F", key: "GOLD", label: "Gold" },
  { yahoo: "DX-Y.NYB", key: "DXY", label: "DXY" },
  { yahoo: "BTC-USD", key: "BTC", label: "BTC" },
  { yahoo: "USDJPY=X", key: "USDJPY", label: "USDJPY" },
];

const CORE_KEYS = ["VIX", "SPX", "GOLD"] as const;

let lastMode: Mode | null = null;
let lastVixBucket: "lt15" | "15_20" | "20_25" | "gt25" | null = null;
let lastVixPrice: number | null = null;
let lastQuotes: Record<string, Quote> = {};
let lastDailySummaryKey = "";

// Per-symbol impulse cooldown: once a symbol fires, it can't fire again for
// COOLDOWN_MS even if the threshold is still crossed on later polls — this is
// what was causing the spam (every 15-min poll re-triggered the same move).
const IMPULSE_COOLDOWN_MS = 4 * 3600_000; // 4 hours per symbol
const lastImpulseFiredAt: Record<string, number> = {};
// Require move to meaningfully worsen (not just stay above threshold) to refire within cooldown
const lastImpulseMoveAbs: Record<string, number> = {};
const REFIRE_ESCALATION = 1.5; // must be 50% bigger than last fired move to refire early
let lastFearGreed: { value: number | null; source: string; label: string } = {
  value: null,
  source: "none",
  label: "—",
};
let timer: NodeJS.Timeout | null = null;
let dailyTimer: NodeJS.Timeout | null = null;
let pollInFlight = false;
let botRef: MyBot | null = null;
let lastWsImpulseAlertAt = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function ownerChatId(): number | null {
  const raw =
    process.env.VIX_ALERT_CHAT_ID?.trim() ||
    process.env.BOT_OWNER_ID?.trim() ||
    process.env.CHAT_ID?.trim() ||
    "";
  const n = Number(raw);
  return Number.isFinite(n) && n !== 0 ? n : null;
}

function vixBucket(vix: number | null): "lt15" | "15_20" | "20_25" | "gt25" | null {
  if (vix == null || !Number.isFinite(vix)) return null;
  if (vix > 25) return "gt25";
  if (vix >= 20) return "20_25";
  if (vix >= 15) return "15_20";
  return "lt15";
}

export function fearGreedLabel(fg: number | null): string {
  if (fg == null || !Number.isFinite(fg)) return "—";
  if (fg < 25) return "Extreme Fear";
  if (fg < 45) return "Fear";
  if (fg < 55) return "Neutral";
  if (fg < 75) return "Greed";
  return "Extreme Greed";
}

function pct(n: number | null): string {
  if (n == null || !Number.isFinite(n)) return "n/a";
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(2)}%`;
}

function num(n: number | null, digits = 2): string {
  if (n == null || !Number.isFinite(n)) return "n/a";
  return n.toLocaleString("en-US", { maximumFractionDigits: digits });
}

const YAHOO_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  Accept: "application/json,text/plain,*/*",
  "Accept-Language": "en-US,en;q=0.9",
};

async function fetchYahooQuoteOnce(
  symbol: string,
  host: "query1" | "query2",
): Promise<{ price: number; changePct24h: number | null }> {
  const url =
    `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?interval=1d&range=5d&includePrePost=false`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    headers: YAHOO_HEADERS,
  });
  if (res.status === 429) {
    const err = new Error(`Yahoo ${symbol} HTTP 429`) as Error & { status?: number };
    err.status = 429;
    throw err;
  }
  if (!res.ok) throw new Error(`Yahoo ${symbol} HTTP ${res.status}`);
  const data = (await res.json()) as {
    chart?: {
      result?: Array<{
        meta?: {
          regularMarketPrice?: number;
          previousClose?: number;
          chartPreviousClose?: number;
          regularMarketPreviousClose?: number;
        };
        indicators?: { quote?: Array<{ close?: Array<number | null> }> };
      }>;
    };
  };
  const result = data.chart?.result?.[0];
  if (!result) throw new Error(`Yahoo ${symbol}: empty result`);
  const meta = result.meta ?? {};
  let price = meta.regularMarketPrice;
  const closes =
    result.indicators?.quote?.[0]?.close?.filter((c): c is number => c != null && Number.isFinite(c)) ??
    [];
  if ((price == null || !Number.isFinite(price)) && closes.length) {
    price = closes[closes.length - 1]!;
  }
  if (price == null || !Number.isFinite(price)) throw new Error(`Yahoo ${symbol}: no price`);

  let changePct24h: number | null = null;
  const prev =
    meta.previousClose ??
    meta.regularMarketPreviousClose ??
    meta.chartPreviousClose ??
    (closes.length >= 2 ? closes[closes.length - 2] : null);
  if (prev != null && Number.isFinite(prev) && prev !== 0) {
    changePct24h = ((price - prev) / prev) * 100;
  }
  return { price, changePct24h };
}

async function fetchYahooQuote(
  symbol: string,
): Promise<{ price: number; changePct24h: number | null }> {
  const hosts: Array<"query1" | "query2"> = ["query1", "query2"];
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    const host = hosts[attempt % hosts.length]!;
    try {
      return await fetchYahooQuoteOnce(symbol, host);
    } catch (err) {
      lastErr = err;
      const status = (err as { status?: number })?.status;
      const backoff = status === 429 ? 1500 * (attempt + 1) + Math.random() * 500 : 400 * (attempt + 1);
      await sleep(backoff);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

const STOOQ_MAP: Record<string, string> = {
  "^VIX": "^vix",
  "^GSPC": "^spx",
  "GC=F": "gc.f",
  "DX-Y.NYB": "dx.f",
  "BTC-USD": "btc.v",
};

async function fetchStooqQuote(
  yahooSymbol: string,
): Promise<{ price: number; changePct24h: number | null } | null> {
  const stooq = STOOQ_MAP[yahooSymbol];
  if (!stooq) return null;
  try {
    const url = `https://stooq.com/q/l/?s=${encodeURIComponent(stooq)}&f=sd2t2ohlcv&h&e=csv`;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(10_000),
      headers: { "User-Agent": YAHOO_HEADERS["User-Agent"]!, Accept: "text/csv,*/*" },
    });
    if (!res.ok) return null;
    const text = await res.text();
    const lines = text.trim().split(/\r?\n/);
    if (lines.length < 2) return null;
    const cols = lines[1]!.split(",");
    const close = Number(cols[6]);
    const open = Number(cols[3]);
    if (!Number.isFinite(close) || close <= 0) return null;
    let changePct24h: number | null = null;
    if (Number.isFinite(open) && open > 0) changePct24h = ((close - open) / open) * 100;
    return { price: close, changePct24h };
  } catch {
    return null;
  }
}

async function fetchAllQuotes(): Promise<Record<string, Quote>> {
  const out: Record<string, Quote> = {};
  for (const s of SYMBOLS) {
    const live = getLiveQuotes()[s.key];
    if (live && Date.now() - live.updatedAt < 90_000) {
      out[s.key] = {
        symbol: s.yahoo,
        label: s.label,
        price: live.price,
        changePct24h: live.changePct24h,
      };
      continue;
    }
    try {
      const q = await fetchYahooQuote(s.yahoo);
      out[s.key] = { symbol: s.yahoo, label: s.label, price: q.price, changePct24h: q.changePct24h };
      await sleep(350 + Math.random() * 200);
    } catch (err) {
      logger.warn({ err, symbol: s.yahoo }, "Yahoo quote failed — trying Stooq");
      const fb = await fetchStooqQuote(s.yahoo);
      if (fb) {
        out[s.key] = {
          symbol: s.yahoo,
          label: s.label,
          price: fb.price,
          changePct24h: fb.changePct24h,
        };
      } else {
        logger.warn({ symbol: s.yahoo }, "VIX monitor quote failed (all sources)");
      }
      await sleep(500);
    }
  }
  return mergeLiveIntoQuotes(out);
}

async function fetchCnnFearGreed(): Promise<number | null> {
  const urls = [
    "https://production.dataviz.cnn.io/index/fearandgreed/graphdata",
    "https://production.dataviz.cnn.io/fear-greed",
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(10_000),
        headers: { "User-Agent": YAHOO_HEADERS["User-Agent"]!, Accept: "application/json" },
      });
      if (!res.ok) continue;
      const data = (await res.json()) as Record<string, unknown>;
      const fg = data.fear_and_greed as { score?: number; rating?: string } | undefined;
      if (fg && typeof fg.score === "number" && Number.isFinite(fg.score)) return fg.score;
      if (typeof data.score === "number" && Number.isFinite(data.score)) return data.score as number;
      if (typeof data.fear_and_greed_historical === "object" && data.fear_and_greed_historical) {
        const hist = data.fear_and_greed_historical as { data?: Array<{ x?: number; y?: number }> };
        const last = hist.data?.[hist.data.length - 1];
        if (last && typeof last.y === "number") return last.y;
      }
    } catch {
      /* next */
    }
  }
  return null;
}

async function fetchCryptoFearGreed(): Promise<number | null> {
  try {
    const res = await fetch("https://api.alternative.me/fng/?limit=1", {
      signal: AbortSignal.timeout(10_000),
      headers: { Accept: "application/json", "User-Agent": "CrescentBot/1.0" },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { data?: Array<{ value?: string }> };
    const v = Number(data.data?.[0]?.value);
    return Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

function deriveMode(vix: number | null, fg: number | null, quotes: Record<string, Quote>): Mode {
  const goldCh = quotes.GOLD?.changePct24h;
  const spxCh = quotes.SPX?.changePct24h;

  if (vix != null && vix > 25 && goldCh != null && goldCh < 0 && spxCh != null && spxCh < 0) {
    return "CASH_PANIC";
  }

  if (vix != null && vix > 25) return "PANIC_RISK_OFF";
  if (fg != null && fg < 25) return "PANIC_RISK_OFF";
  if (vix != null && vix >= 20) return "CAUTION";
  if (fg != null && fg < 40) return "CAUTION";
  if (vix != null && vix < 15) return "GREED_RISK_ON";
  if (fg != null && fg > 60) return "GREED_RISK_ON";
  if ((vix != null && vix >= 15 && vix < 20) || (fg != null && fg >= 40 && fg <= 60)) return "NEUTRAL";
  if (vix == null && fg == null) return "UNKNOWN";
  return "NEUTRAL";
}

function modeAdvice(mode: Mode, quotes: Record<string, Quote>, fgLabel: string): string {
  const goldCh = quotes.GOLD?.changePct24h;
  const spxCh = quotes.SPX?.changePct24h;
  const btcCh = quotes.BTC?.changePct24h;
  const goldFalling = goldCh != null && goldCh < -0.4;
  const goldRising = goldCh != null && goldCh > 0.4;
  const riskOffTape = (spxCh != null && spxCh < -0.8) || (btcCh != null && btcCh < -2);

  switch (mode) {
    case "CASH_PANIC":
      return (
        `🛑 *CASH PANIC*\n` +
        `F&G: *${fgLabel}* · Stay *flat*. No new gold / stock / crypto longs.`
      );
    case "PANIC_RISK_OFF":
      if (goldFalling) {
        return (
          `🔴 *PANIC RISK-OFF* · F&G *${fgLabel}*\n` +
          `Gold already selling (${pct(goldCh)}). *Do not chase longs* — wait pullback hold or stay flat.\n` +
          `Avoid stock/crypto longs.`
        );
      }
      return (
        `🔴 *PANIC RISK-OFF* · F&G *${fgLabel}*\n` +
        `Bias: *Gold only on confirmed pullback*. No stock/crypto longs.`
      );
    case "CAUTION":
      if (goldFalling && riskOffTape) {
        return (
          `🟠 *CAUTION* · F&G *${fgLabel}*\n` +
          `Risk-off tape · Gold ${pct(goldCh)}. *No forced gold buy* — wait structure.\n` +
          `Prefer stand aside or tiny size only on clear LTF bounce.`
        );
      }
      if (goldRising) {
        return (
          `🟠 *CAUTION* · F&G *${fgLabel}*\n` +
          `Gold bid (${pct(goldCh)}). Bias: *hold/trail gold* · size small (0.01). Tight risk.`
        );
      }
      return (
        `🟠 *CAUTION* · F&G *${fgLabel}*\n` +
        `Elevated VIX. Bias: *selective gold dips only* · 0.01 lot · tight SL. No FOMO.`
      );
    case "NEUTRAL":
      return (
        `🟡 *NEUTRAL* · F&G *${fgLabel}*\n` +
        `No forced bias. Trade *London/NY structure only* (XAU bias engine).`
      );
    case "GREED_RISK_ON":
      return (
        `🟢 *GREED RISK-ON* · F&G *${fgLabel}*\n` +
        `Avoid *new gold longs* (crowded safe-haven fade risk).\n` +
        `Bias: *NAS100 / BTC* with plan — not blind buys. Take profits faster.`
      );
    default:
      return `⚪ *UNKNOWN* · F&G *${fgLabel}* — data incomplete. Stand by.`;
  }
}

function formatSnapshot(s: Snapshot, title: string): string {
  const q = s.quotes;
  const body: string[] = [
    `📊 *${title}*`,
    `━━━━━━━━━━━━━━━━━━`,
    ``,
    modeAdvice(s.mode, q, s.fearGreedLabel),
    ``,
    `*VIX:* ${num(s.vix, 2)}`,
    `*Fear & Greed:* ${s.fearGreed != null ? num(s.fearGreed, 0) : "n/a"} — *${s.fearGreedLabel}* _(${s.fearGreedSource})_`,
    ``,
    `*Tape:*`,
  ];
  const rows: Array<[Quote | undefined, number]> = [
    [q.VIX, 2],
    [q.SPX, 2],
    [q.GOLD, 2],
    [q.DXY, 3],
    [q.BTC, 0],
    [q.USDJPY, 3],
  ];
  for (const [qq, d] of rows) {
    if (qq && Number.isFinite(qq.price)) {
      body.push(`• ${qq.label} ${num(qq.price, d)} (${pct(qq.changePct24h)})`);
    }
  }
  if (s.liveSources.length) {
    body.push(``);
    body.push(`_Live WS: ${s.liveSources.join(", ")}_`);
  }
  if (s.missing.length) {
    body.push(`_Missing: ${s.missing.join(", ")}_`);
  }
  body.push(``);
  body.push(`_Nairobi ${s.at.toLocaleString("en-GB", { timeZone: "Africa/Nairobi" })}_`);
  return body.join("\n");
}

async function buildSnapshot(): Promise<Snapshot> {
  const quotes = await fetchAllQuotes();
  const vix = quotes.VIX?.price ?? null;

  let fearGreed: number | null = null;
  let fearGreedSource = "none";
  fearGreed = await fetchCnnFearGreed();
  if (fearGreed != null) {
    fearGreedSource = "CNN";
  } else {
    fearGreed = await fetchCryptoFearGreed();
    if (fearGreed != null) fearGreedSource = "crypto F&G";
    else if (vix != null) {
      fearGreed = Math.max(1, Math.min(99, Math.round(100 - vix * 2.5)));
      fearGreedSource = "VIX-only";
    }
  }
  const label = fearGreedLabel(fearGreed);
  lastFearGreed = { value: fearGreed, source: fearGreedSource, label };

  const missing = SYMBOLS.filter((s) => !quotes[s.key]?.price).map((s) => s.key);
  const coreOk = CORE_KEYS.every((k) => quotes[k]?.price != null && Number.isFinite(quotes[k]!.price));
  const valid =
    ((vix != null && Number.isFinite(vix)) || (fearGreed != null && quotes.SPX?.price != null)) &&
    (coreOk || (vix != null && quotes.SPX?.price != null));

  const live = getLiveQuotes();
  const liveSources = Object.values(live)
    .filter((l) => Date.now() - l.updatedAt < 120_000)
    .map((l) => `${l.key}@${l.source}`);

  const mode = deriveMode(vix, fearGreed, quotes);
  return {
    at: new Date(),
    quotes,
    vix,
    fearGreed,
    fearGreedSource,
    fearGreedLabel: label,
    mode,
    valid,
    missing,
    liveSources,
  };
}

function snapshotFromLive(impulse: ImpulseEvent): Snapshot | null {
  const quotes: Record<string, Quote> = { ...lastQuotes };
  const live = getLiveQuotes();
  for (const [key, l] of Object.entries(live)) {
    if (Date.now() - l.updatedAt > 120_000) continue;
    quotes[key] = {
      symbol: key,
      label: l.label,
      price: l.price,
      changePct24h: l.changePct24h,
    };
  }
  const vix = quotes.VIX?.price ?? lastVixPrice;
  if (vix == null && !quotes.BTC && !quotes.GOLD) return null;
  const mode = deriveMode(vix, lastFearGreed.value, quotes);
  const missing = SYMBOLS.filter((s) => !quotes[s.key]?.price).map((s) => s.key);
  return {
    at: new Date(),
    quotes,
    vix,
    fearGreed: lastFearGreed.value,
    fearGreedSource: lastFearGreed.source,
    fearGreedLabel: lastFearGreed.label,
    mode,
    valid: true,
    missing,
    liveSources: [`${impulse.key}@${impulse.source}`],
  };
}

function impulseGate(key: string, moveAbs: number, now: number): boolean {
  const lastAt = lastImpulseFiredAt[key];
  if (lastAt == null) return true; // never fired — allow
  const sinceLast = now - lastAt;
  if (sinceLast >= IMPULSE_COOLDOWN_MS) return true; // cooldown expired — allow
  // Still in cooldown: only allow if the move escalated significantly further
  const prevMove = lastImpulseMoveAbs[key] ?? 0;
  return moveAbs >= prevMove * REFIRE_ESCALATION;
}

function markImpulseFired(key: string, moveAbs: number, now: number): void {
  lastImpulseFiredAt[key] = now;
  lastImpulseMoveAbs[key] = moveAbs;
}

function detectImpulse(snap: Snapshot): string | null {
  const now = Date.now();
  const reasons: string[] = [];

  if (snap.vix != null && lastVixPrice != null) {
    const d = snap.vix - lastVixPrice;
    const abs = Math.abs(d);
    const isBigMove = abs >= 2.0 || (lastVixPrice > 0 && abs / lastVixPrice >= 0.12);
    if (isBigMove && impulseGate("VIX", abs, now)) {
      reasons.push(`VIX ${d > 0 ? "+" : ""}${d.toFixed(2)} pts (${lastVixPrice.toFixed(2)} → ${snap.vix.toFixed(2)})`);
      markImpulseFired("VIX", abs, now);
    }
  }

  for (const key of ["SPX", "GOLD", "BTC"] as const) {
    const dayPct = snap.quotes[key]?.changePct24h;
    const priceNow = snap.quotes[key]?.price;
    const pricePrev = lastQuotes[key]?.price;

    // Poll-to-poll move (short-term jolt)
    if (priceNow != null && pricePrev != null && pricePrev > 0) {
      const move = ((priceNow - pricePrev) / pricePrev) * 100;
      const thr = key === "BTC" ? 2.5 : key === "GOLD" ? 0.8 : 0.7;
      const moveAbs = Math.abs(move);
      if (moveAbs >= thr && impulseGate(`${key}_poll`, moveAbs, now)) {
        reasons.push(`${key} ${move > 0 ? "+" : ""}${move.toFixed(2)}% vs last poll`);
        markImpulseFired(`${key}_poll`, moveAbs, now);
      }
    }

    // Day-level move (sustained trend) — separate cooldown key so it doesn't
    // refire every single poll while the day stays red/green past threshold
    if (dayPct != null) {
      const dayThr = key === "BTC" ? 4 : 1.5;
      const dayAbs = Math.abs(dayPct);
      if (dayAbs >= dayThr && impulseGate(`${key}_day`, dayAbs, now)) {
        if (!reasons.some((r) => r.startsWith(key))) {
          reasons.push(`${key} day ${pct(dayPct)}`);
          markImpulseFired(`${key}_day`, dayAbs, now);
        }
      }
    }
  }

  return reasons.length ? reasons.join("; ") : null;
}

async function premiumRecipientIds(): Promise<number[]> {
  try {
    const rows = await db
      .select({ userId: accessTable.userId, tier: accessTable.tier, isApproved: accessTable.isApproved })
      .from(accessTable)
      .where(
        and(
          eq(accessTable.isApproved, true),
          or(eq(accessTable.tier, "premium"), eq(accessTable.tier, "vip")),
        ),
      );
    return rows.map((r) => Number(r.userId)).filter((id) => Number.isFinite(id) && id > 0);
  } catch (err) {
    logger.warn({ err }, "premiumRecipientIds failed");
    return [];
  }
}

async function sendMarkdown(bot: MyBot, chatId: number, text: string): Promise<void> {
  await bot.api.sendMessage(chatId, text, { parse_mode: "Markdown" }).catch(async () => {
    await bot.api.sendMessage(chatId, text.replace(/[*_`]/g, "")).catch(() => {});
  });
}

async function sendPremiumAndOwner(bot: MyBot, text: string, includeOwner = true): Promise<void> {
  const ids = new Set<number>();
  if (includeOwner) {
    const o = ownerChatId();
    if (o) ids.add(o);
  }
  for (const id of await premiumRecipientIds()) ids.add(id);
  for (const id of ids) {
    await sendMarkdown(bot, id, text);
    await sleep(80);
  }
  logger.info({ recipients: ids.size }, "VIX broadcast done");
}

async function onWsImpulse(ev: ImpulseEvent): Promise<void> {
  const bot = botRef;
  if (!bot) return;
  const now = Date.now();
  if (now - lastWsImpulseAlertAt < 30 * 60_000) return; // global 30-min gap between any live impulse alerts
  lastWsImpulseAlertAt = now;

  const snap = snapshotFromLive(ev);
  if (!snap) return;

  const title = `⚡ LIVE IMPULSE · ${ev.label} ${ev.movePct > 0 ? "+" : ""}${ev.movePct.toFixed(2)}% / ${ev.windowSec}s`;
  await sendPremiumAndOwner(bot, formatSnapshot(snap, title));
  logger.info({ ev }, "WS impulse alert sent");

  if (snap.vix != null) lastVixPrice = snap.vix;
  lastQuotes = { ...lastQuotes, ...snap.quotes };
  lastMode = snap.mode;
  lastVixBucket = vixBucket(snap.vix);
}

async function pollOnce(bot: MyBot, _force = false): Promise<void> {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const snap = await buildSnapshot();

    if (!snap.valid) {
      logger.warn(
        { missing: snap.missing, vix: snap.vix, mode: snap.mode },
        "VIX poll skipped send — incomplete data",
      );
      if (snap.vix != null) lastVixPrice = snap.vix;
      if (Object.keys(snap.quotes).length) lastQuotes = { ...lastQuotes, ...snap.quotes };
      return;
    }

    const bucket = vixBucket(snap.vix);
    const modeChanged = lastMode != null && lastMode !== snap.mode;
    const vixCrossed =
      lastVixBucket != null && bucket != null && lastVixBucket !== bucket;
    const impulse = detectImpulse(snap);

    const shouldAlert = modeChanged || vixCrossed || !!impulse;

    if (shouldAlert) {
      let title = "REGIME UPDATE";
      if (impulse) title = `IMPULSE ALERT · ${impulse}`;
      else if (modeChanged) title = `MODE CHANGE · ${lastMode} → ${snap.mode}`;
      else if (vixCrossed) title = `VIX BAND · ${lastVixBucket} → ${bucket}`;

      await sendPremiumAndOwner(bot, formatSnapshot(snap, title));
      logger.info(
        { mode: snap.mode, vix: snap.vix, fg: snap.fearGreed, label: snap.fearGreedLabel, impulse },
        "VIX alert sent",
      );
    } else {
      logger.info({ mode: snap.mode, vix: snap.vix, fg: snap.fearGreedLabel }, "VIX poll quiet");
    }

    lastMode = snap.mode;
    lastVixBucket = bucket;
    if (snap.vix != null) lastVixPrice = snap.vix;
    lastQuotes = { ...lastQuotes, ...snap.quotes };
  } catch (err) {
    logger.error({ err }, "VIX pollOnce failed");
  } finally {
    pollInFlight = false;
  }
}

async function sendDailySummary(bot: MyBot): Promise<void> {
  try {
    const snap = await buildSnapshot();
    if (!snap.valid) {
      logger.warn("Daily VIX summary skipped — invalid snapshot");
      return;
    }
    const key = snap.at.toLocaleDateString("en-CA", { timeZone: "Africa/Nairobi" });
    if (key === lastDailySummaryKey) return;
    lastDailySummaryKey = key;
    await sendPremiumAndOwner(
      bot,
      formatSnapshot(snap, `DAILY REGIME · ${key} (08:00 EAT)`),
    );
    lastMode = snap.mode;
    lastVixBucket = vixBucket(snap.vix);
    if (snap.vix != null) lastVixPrice = snap.vix;
    lastQuotes = { ...lastQuotes, ...snap.quotes };
  } catch (err) {
    logger.error({ err }, "Daily VIX summary failed");
  }
}

function msUntilNextNairobiHour(hour: number): number {
  const now = Date.now();
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date(now)).filter((p) => p.type !== "literal").map((p) => [p.type, p.value]),
  );
  const y = Number(parts.year);
  const m = Number(parts.month);
  const d = Number(parts.day);
  const h = Number(parts.hour);
  const mi = Number(parts.minute);
  const s = Number(parts.second);
  const nairobiAsUtc = Date.UTC(y, m - 1, d, h, mi, s);
  let target = Date.UTC(y, m - 1, d, hour, 0, 0);
  if (target <= nairobiAsUtc) target += 24 * 3600_000;
  const delay = target - nairobiAsUtc;
  return Math.max(5_000, delay);
}

/** Primary entry used by bot/index.ts */
export function startVixFearGreedMonitor(bot: MyBot): void {
  if (process.env.VIX_MONITOR_DISABLED === "1" || process.env.VIX_MONITOR_DISABLED === "true") {
    logger.info("VIX monitor disabled");
    return;
  }
  botRef = bot;
  if (timer) return;

  startMarketStreams({
    onImpulse: (ev) => {
      void onWsImpulse(ev);
    },
  });

  const everyMs = Math.max(
    5 * 60_000,
    Number(process.env.VIX_POLL_MS ?? 15 * 60_000) || 15 * 60_000,
  );

  setTimeout(() => void pollOnce(bot, true), 45_000);
  timer = setInterval(() => void pollOnce(bot), everyMs);

  const armDaily = () => {
    const wait = msUntilNextNairobiHour(8);
    dailyTimer = setTimeout(() => {
      void sendDailySummary(bot).finally(() => armDaily());
    }, wait);
    logger.info({ waitMin: Math.round(wait / 60_000) }, "VIX daily summary armed (08:00 EAT)");
  };
  armDaily();

  logger.info({ everyMs, streams: marketStreamStatus() }, "VIX monitor started");
}

/** Primary entry used by bot/index.ts */
export function registerVixMonitorHandlers(bot: MyBot): void {
  bot.command("vix", async (ctx) => {
    await ctx.reply("Building regime card…");
    try {
      const snap = await buildSnapshot();
      await ctx.reply(formatSnapshot(snap, "VIX / FEAR & GREED"), { parse_mode: "Markdown" }).catch(
        async () => {
          await ctx.reply(formatSnapshot(snap, "VIX / FEAR & GREED").replace(/[*_`]/g, ""));
        },
      );
    } catch (err) {
      await ctx.reply(`VIX failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}

// Back-compat aliases
export const startVixMonitor = startVixFearGreedMonitor;
export const registerVixHandlers = registerVixMonitorHandlers;

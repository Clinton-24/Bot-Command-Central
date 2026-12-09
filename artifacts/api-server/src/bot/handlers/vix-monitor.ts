/**
 * VIX Fear / Greed market regime monitor
 *
 * - REST poll (sequential Yahoo + Stooq) for VIX / SPX / DXY / etc.
 * - WebSocket live cache (Binance BTC, optional Finnhub gold/FX) merged into snapshots
 * - Immediate alerts on mode change, VIX band cross, REST impulse, or WS impulse
 * - Daily summary 08:00 Africa/Nairobi → owner + premium/VIP (valid data only)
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
let lastFearGreed: { value: number | null; source: string } = { value: null, source: "none" };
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
    // Prefer live WS for BTC / GOLD / USDJPY when fresh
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
      const fg = data.fear_and_greed as { score?: number } | undefined;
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

  const panic = (vix != null && vix > 25) || (fg != null && fg < 25);
  const caution =
    (vix != null && vix >= 20 && vix <= 25) || (fg != null && fg >= 25 && fg < 40);
  const neutral =
    (vix != null && vix >= 15 && vix < 20) || (fg != null && fg >= 40 && fg <= 60);
  const greed = (vix != null && vix < 15) || (fg != null && fg > 60);

  if (panic) return "PANIC_RISK_OFF";
  if (caution) return "CAUTION";
  if (greed) return "GREED_RISK_ON";
  if (neutral) return "NEUTRAL";
  if (vix == null && fg == null) return "UNKNOWN";
  return "NEUTRAL";
}

function modeAdvice(mode: Mode): string {
  switch (mode) {
    case "CASH_PANIC":
      return "🛑 *CASH PANIC* — Stay flat. No new positions (stocks / crypto / gold).";
    case "PANIC_RISK_OFF":
      return "🔴 *PANIC RISK-OFF* — Buy *Gold only on pullback*. No stock/crypto longs.";
    case "CAUTION":
      return "🟠 *CAUTION* — Gold buy bias · size **0.01 lot**. Tight risk.";
    case "NEUTRAL":
      return "🟡 *NEUTRAL* — Wait for *London Open*. No forced trades.";
    case "GREED_RISK_ON":
      return "🟢 *GREED RISK-ON* — Avoid Gold. Prefer *NAS100 / BTC* longs with plan.";
    default:
      return "⚪ *UNKNOWN* — Data incomplete. Stand by.";
  }
}

function formatSnapshot(s: Snapshot, title: string): string {
  const q = s.quotes;
  const body: string[] = [
    `📊 *${title}*`,
    `━━━━━━━━━━━━━━━━━━`,
    ``,
    modeAdvice(s.mode),
    ``,
    `*VIX:* ${num(s.vix, 2)}  ·  *F&G:* ${s.fearGreed != null ? num(s.fearGreed, 0) : "n/a"} _(${s.fearGreedSource})_`,
    ``,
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
  lastFearGreed = { value: fearGreed, source: fearGreedSource };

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
    mode,
    valid,
    missing,
    liveSources,
  };
}

/** Snapshot from live cache + last known REST without full Yahoo pass (for WS impulses) */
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
    mode,
    valid: true,
    missing,
    liveSources: [`${impulse.key}@${impulse.source}`],
  };
}

function detectImpulse(snap: Snapshot): string | null {
  const reasons: string[] = [];
  if (snap.vix != null && lastVixPrice != null) {
    const d = snap.vix - lastVixPrice;
    const abs = Math.abs(d);
    if (abs >= 2.0 || (lastVixPrice > 0 && abs / lastVixPrice >= 0.12)) {
      reasons.push(`VIX ${d > 0 ? "+" : ""}${d.toFixed(2)} pts (${lastVixPrice.toFixed(2)} → ${snap.vix.toFixed(2)})`);
    }
  }
  for (const key of ["SPX", "GOLD", "BTC"] as const) {
    const now = snap.quotes[key]?.changePct24h;
    const priceNow = snap.quotes[key]?.price;
    const pricePrev = lastQuotes[key]?.price;
    if (priceNow != null && pricePrev != null && pricePrev > 0) {
      const move = ((priceNow - pricePrev) / pricePrev) * 100;
      const thr = key === "BTC" ? 2.5 : key === "GOLD" ? 0.8 : 0.7;
      if (Math.abs(move) >= thr) {
        reasons.push(`${key} ${move > 0 ? "+" : ""}${move.toFixed(2)}% vs last poll`);
      }
    }
    if (now != null && Math.abs(now) >= (key === "BTC" ? 4 : 1.5)) {
      if (!reasons.some((r) => r.startsWith(key))) reasons.push(`${key} day ${pct(now)}`);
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
  if (now - lastWsImpulseAlertAt < 90_000) return; // global debounce
  lastWsImpulseAlertAt = now;

  const snap = snapshotFromLive(ev);
  if (!snap) return;

  const title = `⚡ LIVE IMPULSE · ${ev.label} ${ev.movePct > 0 ? "+" : ""}${ev.movePct.toFixed(2)}% / ${ev.windowSec}s`;
  await sendPremiumAndOwner(bot, formatSnapshot(snap, title));
  logger.info({ ev }, "WS impulse alert sent");

  // soft-update anchors
  if (snap.vix != null) lastVixPrice = snap.vix;
  lastQuotes = { ...lastQuotes, ...snap.quotes };
  lastMode = snap.mode;
  lastVixBucket = vixBucket(snap.vix);
}

async function pollOnce(bot: MyBot, force = false): Promise<void> {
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
      lastVixBucket != null &&
      bucket != null &&
      lastVixBucket !== bucket;

    const impulse = detectImpulse(snap);
    const shouldAlert =
      force || lastMode == null || modeChanged || vixCrossed || impulse != null;

    if (shouldAlert) {
      const reason =
        lastMode == null
          ? "Monitor online"
          : modeChanged
            ? `Mode ${lastMode} → ${snap.mode}`
            : vixCrossed
              ? `VIX band ${lastVixBucket} → ${bucket}`
              : impulse
                ? `Impulse: ${impulse}`
                : "Update";
      const title =
        impulse && !modeChanged && !vixCrossed
          ? `IMPULSE ALERT · ${reason}`
          : `MARKET REGIME · ${reason}`;
      await sendPremiumAndOwner(bot, formatSnapshot(snap, title));
      logger.info({ mode: snap.mode, vix: snap.vix, fg: snap.fearGreed, reason }, "VIX alert sent");
    } else {
      logger.info({ mode: snap.mode, vix: snap.vix, live: snap.liveSources }, "VIX poll — no alert");
    }

    lastMode = snap.mode;
    lastVixBucket = bucket;
    if (snap.vix != null) lastVixPrice = snap.vix;
    lastQuotes = { ...snap.quotes };
  } catch (err) {
    logger.error({ err }, "VIX monitor poll failed");
  } finally {
    pollInFlight = false;
  }
}

function nairobiParts(d = new Date()): { y: number; m: number; day: number; h: number; min: number } {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(d).map((p) => [p.type, p.value]));
  return {
    y: Number(parts.year),
    m: Number(parts.month),
    day: Number(parts.day),
    h: Number(parts.hour),
    min: Number(parts.minute),
  };
}

async function maybeDailySummary(bot: MyBot): Promise<void> {
  const p = nairobiParts();
  if (p.h !== 8) return;
  const key = `${p.y}-${p.m}-${p.day}`;
  if (key === lastDailySummaryKey) return;
  try {
    const snap = await buildSnapshot();
    if (!snap.valid || snap.vix == null) {
      logger.warn({ missing: snap.missing }, "VIX daily summary skipped — invalid data");
      return;
    }
    lastDailySummaryKey = key;
    lastMode = snap.mode;
    lastVixBucket = vixBucket(snap.vix);
    if (snap.vix != null) lastVixPrice = snap.vix;
    lastQuotes = { ...snap.quotes };
    await sendPremiumAndOwner(bot, formatSnapshot(snap, "DAILY MARKET SUMMARY · 08:00 EAT"), true);
    logger.info({ key, mode: snap.mode, vix: snap.vix }, "VIX daily summary sent (premium + owner)");
  } catch (err) {
    logger.error({ err }, "VIX daily summary failed");
  }
}

function msUntilNextNairobiHour(hour: number, minute = 0): number {
  const now = Date.now();
  for (let addMin = 0; addMin < 48 * 60; addMin++) {
    const t = new Date(now + addMin * 60_000);
    const p = nairobiParts(t);
    if (p.h === hour && p.min === minute) {
      const delay = t.getTime() - now;
      if (delay >= 5_000) return delay;
    }
  }
  return 60 * 60 * 1000;
}

export function startVixFearGreedMonitor(bot: MyBot): void {
  if (process.env.VIX_MONITOR_DISABLED === "1" || process.env.VIX_MONITOR_DISABLED === "true") {
    logger.info("VIX Fear/Greed monitor disabled via VIX_MONITOR_DISABLED");
    return;
  }
  if (timer) return;
  botRef = bot;

  // Real-time WebSocket streams (BTC always; gold/FX if FINNHUB_API_KEY)
  startMarketStreams((ev) => {
    void onWsImpulse(ev);
  });

  const everyMs = Math.max(
    5 * 60_000,
    Number(process.env.VIX_POLL_MS ?? 15 * 60_000) || 15 * 60_000,
  );

  setTimeout(() => {
    void pollOnce(bot, false);
  }, 45_000);

  timer = setInterval(() => {
    void pollOnce(bot, false);
    void maybeDailySummary(bot);
  }, everyMs);

  const scheduleDaily = (): void => {
    const delay = msUntilNextNairobiHour(8, 0);
    dailyTimer = setTimeout(() => {
      void maybeDailySummary(bot).finally(() => scheduleDaily());
    }, delay);
    logger.info({ nextInMs: delay }, "Next VIX daily summary scheduled (08:00 Nairobi)");
  };
  scheduleDaily();

  logger.info({ everyMs, ws: marketStreamStatus() }, "VIX Fear/Greed monitor started");
}

export function registerVixMonitorHandlers(bot: MyBot): void {
  bot.command("vix", async (ctx) => {
    const uid = ctx.from?.id;
    if (!uid) return;
    const oid = ownerChatId();
    const isOwn = oid != null && uid === oid;
    let allowed = isOwn;
    if (!allowed) {
      try {
        const [rec] = await db.select().from(accessTable).where(eq(accessTable.userId, uid));
        allowed =
          !!rec && rec.isApproved && (rec.tier === "premium" || rec.tier === "vip");
      } catch {
        allowed = false;
      }
    }
    if (!allowed) {
      await ctx.reply("VIX monitor is for Premium / VIP (or owner). Use /plans.");
      return;
    }
    await ctx.reply("Fetching VIX / Fear & Greed (incl. live WS)…");
    try {
      const snap = await buildSnapshot();
      if (!snap.valid) {
        await ctx.reply(
          `Data incomplete right now (missing: ${snap.missing.join(", ") || "core quotes"}). Try again in a minute.`,
        );
        return;
      }
      lastMode = snap.mode;
      lastVixBucket = vixBucket(snap.vix);
      if (snap.vix != null) lastVixPrice = snap.vix;
      lastQuotes = { ...snap.quotes };
      const st = marketStreamStatus();
      const extra = `\n_WS binance=${st.binance ? "on" : "off"} finnhub=${st.finnhub ? "on" : "off"}_`;
      await ctx.reply(formatSnapshot(snap, "MARKET REGIME · manual") + extra, {
        parse_mode: "Markdown",
      });
    } catch (err) {
      await ctx.reply(`Failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}

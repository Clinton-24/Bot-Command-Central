/**
 * VIX Fear / Greed market regime monitor
 *
 * Polls every 30 minutes (Yahoo Finance chart API — same source yfinance uses).
 * Alerts owner when regime mode changes or VIX crosses 20 / 25.
 * Daily summary at 10:00 Africa/Nairobi (EAT, UTC+3).
 *
 * Does not register user-facing commands that conflict with existing ones.
 */
import type { MyBot } from "../index";
import { logger } from "../../lib/logger";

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
};

const SYMBOLS: Array<{ yahoo: string; key: string; label: string }> = [
  { yahoo: "^VIX", key: "VIX", label: "VIX" },
  { yahoo: "^GSPC", key: "SPX", label: "S&P 500" },
  { yahoo: "GC=F", key: "GOLD", label: "Gold" },
  { yahoo: "DX-Y.NYB", key: "DXY", label: "DXY" },
  { yahoo: "BTC-USD", key: "BTC", label: "BTC" },
  { yahoo: "USDJPY=X", key: "USDJPY", label: "USDJPY" },
];

let lastMode: Mode | null = null;
let lastVixBucket: "lt15" | "15_20" | "20_25" | "gt25" | null = null;
let lastDailySummaryKey = "";
let timer: NodeJS.Timeout | null = null;
let dailyTimer: NodeJS.Timeout | null = null;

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
  if (n == null || !Number.isFinite(n)) return "—";
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(2)}%`;
}

function num(n: number | null, digits = 2): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return n.toLocaleString("en-US", { maximumFractionDigits: digits });
}

async function fetchYahooQuote(symbol: string): Promise<{ price: number; changePct24h: number | null }> {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?interval=1d&range=5d&includePrePost=false`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(12_000),
    headers: {
      "User-Agent": "CrescentBot/1.0 (market monitor)",
      Accept: "application/json",
    },
  });
  if (!res.ok) throw new Error(`Yahoo ${symbol} HTTP ${res.status}`);
  const data = (await res.json()) as {
    chart?: {
      result?: Array<{
        meta?: { regularMarketPrice?: number; previousClose?: number; chartPreviousClose?: number };
        indicators?: { quote?: Array<{ close?: Array<number | null> }> };
      }>;
    };
  };
  const result = data.chart?.result?.[0];
  if (!result) throw new Error(`Yahoo ${symbol}: empty result`);
  const meta = result.meta ?? {};
  let price = meta.regularMarketPrice;
  const closes = result.indicators?.quote?.[0]?.close?.filter((c): c is number => c != null && Number.isFinite(c)) ?? [];
  if ((price == null || !Number.isFinite(price)) && closes.length) price = closes[closes.length - 1]!;
  if (price == null || !Number.isFinite(price)) throw new Error(`Yahoo ${symbol}: no price`);

  let changePct24h: number | null = null;
  const prev =
    meta.previousClose ??
    meta.chartPreviousClose ??
    (closes.length >= 2 ? closes[closes.length - 2] : null);
  if (prev != null && Number.isFinite(prev) && prev !== 0) {
    changePct24h = ((price - prev) / prev) * 100;
  }
  return { price, changePct24h };
}

async function fetchAllQuotes(): Promise<Record<string, Quote>> {
  const out: Record<string, Quote> = {};
  await Promise.all(
    SYMBOLS.map(async (s) => {
      try {
        const q = await fetchYahooQuote(s.yahoo);
        out[s.key] = { symbol: s.yahoo, label: s.label, price: q.price, changePct24h: q.changePct24h };
      } catch (err) {
        logger.warn({ err, symbol: s.yahoo }, "VIX monitor quote failed");
      }
    }),
  );
  return out;
}

/** CNN Fear & Greed (equity). */
async function fetchCnnFearGreed(): Promise<number | null> {
  const urls = [
    "https://production.dataviz.cnn.io/index/fearandgreed/graphdata",
    "https://production.dataviz.cnn.io/fear-greed",
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(10_000),
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; CrescentBot/1.0)",
          Accept: "application/json",
        },
      });
      if (!res.ok) continue;
      const data = (await res.json()) as Record<string, unknown>;
      // graphdata shape: { fear_and_greed: { score: number } }
      const fg = data.fear_and_greed as { score?: number } | undefined;
      if (fg && typeof fg.score === "number" && Number.isFinite(fg.score)) return fg.score;
      if (typeof data.score === "number" && Number.isFinite(data.score)) return data.score as number;
      if (typeof data.fear_and_greed_historical === "object" && data.fear_and_greed_historical) {
        const hist = data.fear_and_greed_historical as { data?: Array<{ x?: number; y?: number }> };
        const last = hist.data?.[hist.data.length - 1];
        if (last && typeof last.y === "number") return last.y;
      }
    } catch {
      /* try next */
    }
  }
  return null;
}

/** Crypto Fear & Greed (alternative.me). */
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

  // Special: VIX > 25 AND Gold < 0% AND SPX < 0% → CASH PANIC
  if (
    vix != null &&
    vix > 25 &&
    goldCh != null &&
    goldCh < 0 &&
    spxCh != null &&
    spxCh < 0
  ) {
    return "CASH_PANIC";
  }

  // Prefer explicit VIX bands; F&G used as OR condition per spec
  const panic = (vix != null && vix > 25) || (fg != null && fg < 25);
  const caution =
    (vix != null && vix >= 20 && vix <= 25) || (fg != null && fg >= 25 && fg < 40);
  const neutral =
    (vix != null && vix >= 15 && vix < 20) || (fg != null && fg >= 40 && fg <= 60);
  const greed = (vix != null && vix < 15) || (fg != null && fg > 60);

  // Priority: panic > caution > greed > neutral when signals overlap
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
  const lines = [
    `📊 *${title}*`,
    `━━━━━━━━━━━━━━━━━━`,
    ``,
    modeAdvice(s.mode),
    ``,
    `*VIX:* ${num(s.vix, 2)}  ·  *F&G:* ${s.fearGreed != null ? num(s.fearGreed, 0) : "—"} _(${s.fearGreedSource})_`,
    ``,
    `• VIX ${num(q.VIX?.price, 2)} (${pct(q.VIX?.changePct24h ?? null)})`,
    `• SPX ${num(q.SPX?.price, 2)} (${pct(q.SPX?.changePct24h ?? null)})`,
    `• Gold ${num(q.GOLD?.price, 2)} (${pct(q.GOLD?.changePct24h ?? null)})`,
    `• DXY ${num(q.DXY?.price, 3)} (${pct(q.DXY?.changePct24h ?? null)})`,
    `• BTC ${num(q.BTC?.price, 0)} (${pct(q.BTC?.changePct24h ?? null)})`,
    `• USDJPY ${num(q.USDJPY?.price, 3)} (${pct(q.USDJPY?.changePct24h ?? null)})`,
    ``,
    `_Nairobi ${s.at.toLocaleString("en-GB", { timeZone: "Africa/Nairobi" })}_`,
  ];
  return lines.join("\n");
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
      // VIX-only synthetic: invert rough scale 10→80, 40→10
      fearGreed = Math.max(1, Math.min(99, Math.round(100 - vix * 2.5)));
      fearGreedSource = "VIX-only";
    }
  }

  const mode = deriveMode(vix, fearGreed, quotes);
  return {
    at: new Date(),
    quotes,
    vix,
    fearGreed,
    fearGreedSource,
    mode,
  };
}

async function sendOwner(bot: MyBot, text: string): Promise<void> {
  const chatId = ownerChatId();
  if (!chatId) {
    logger.warn("VIX monitor: no BOT_OWNER_ID / VIX_ALERT_CHAT_ID — skip send");
    return;
  }
  await bot.api.sendMessage(chatId, text, { parse_mode: "Markdown" }).catch(async () => {
    await bot.api.sendMessage(chatId, text.replace(/[*_`]/g, "")).catch(() => {});
  });
}

async function pollOnce(bot: MyBot, force = false): Promise<void> {
  try {
    const snap = await buildSnapshot();
    const bucket = vixBucket(snap.vix);
    const modeChanged = lastMode != null && lastMode !== snap.mode;
    const vixCrossed =
      lastVixBucket != null &&
      bucket != null &&
      lastVixBucket !== bucket &&
      (bucket === "20_25" || bucket === "gt25" || lastVixBucket === "20_25" || lastVixBucket === "gt25");

    const shouldAlert = force || lastMode == null || modeChanged || vixCrossed;

    if (shouldAlert) {
      const reason =
        lastMode == null
          ? "Monitor online"
          : modeChanged
            ? `Mode ${lastMode} → ${snap.mode}`
            : `VIX band ${lastVixBucket} → ${bucket}`;
      await sendOwner(bot, formatSnapshot(snap, `MARKET REGIME · ${reason}`));
      logger.info({ mode: snap.mode, vix: snap.vix, fg: snap.fearGreed, reason }, "VIX alert sent");
    } else {
      logger.info({ mode: snap.mode, vix: snap.vix }, "VIX poll — no alert");
    }

    lastMode = snap.mode;
    lastVixBucket = bucket;
  } catch (err) {
    logger.error({ err }, "VIX monitor poll failed");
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
  // 10:00–10:04 EAT window (poll every 30m may miss exact minute — also check on 30m tick)
  if (p.h !== 10) return;
  const key = `${p.y}-${p.m}-${p.day}`;
  if (key === lastDailySummaryKey) return;
  try {
    const snap = await buildSnapshot();
    lastDailySummaryKey = key;
    lastMode = snap.mode;
    lastVixBucket = vixBucket(snap.vix);
    await sendOwner(bot, formatSnapshot(snap, "DAILY MARKET SUMMARY · 10:00 EAT"));
    logger.info({ key, mode: snap.mode }, "VIX daily summary sent");
  } catch (err) {
    logger.error({ err }, "VIX daily summary failed");
  }
}

function msUntilNextNairobiHour(hour: number, minute = 0): number {
  const now = Date.now();
  // Search next 48h for target Nairobi time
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

  const everyMs = Math.max(5 * 60_000, Number(process.env.VIX_POLL_MS ?? 30 * 60_000) || 30 * 60_000);

  // First poll shortly after boot
  setTimeout(() => {
    void pollOnce(bot, true);
  }, 15_000);

  timer = setInterval(() => {
    void pollOnce(bot, false);
    void maybeDailySummary(bot);
  }, everyMs);

  const scheduleDaily = (): void => {
    const delay = msUntilNextNairobiHour(10, 0);
    dailyTimer = setTimeout(() => {
      void maybeDailySummary(bot).finally(() => scheduleDaily());
    }, delay);
    logger.info({ nextInMs: delay }, "Next VIX daily summary scheduled (10:00 Nairobi)");
  };
  scheduleDaily();

  logger.info({ everyMs }, "VIX Fear/Greed monitor started");
}

/** Manual trigger for owner testing: /vix */
export function registerVixMonitorHandlers(bot: MyBot): void {
  bot.command("vix", async (ctx) => {
    const oid = ownerChatId();
    if (!ctx.from || !oid || ctx.from.id !== oid) {
      await ctx.reply("Owner only.");
      return;
    }
    await ctx.reply("Fetching VIX / Fear & Greed…");
    try {
      const snap = await buildSnapshot();
      lastMode = snap.mode;
      lastVixBucket = vixBucket(snap.vix);
      await ctx.reply(formatSnapshot(snap, "MARKET REGIME · manual"), {
        parse_mode: "Markdown",
      });
    } catch (err) {
      await ctx.reply(`Failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}

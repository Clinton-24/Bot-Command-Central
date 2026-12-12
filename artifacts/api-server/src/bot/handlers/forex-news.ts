/**
 * Forex News — calendar + 10-min pre-alerts.
 * Interactive tools (calendar / filters): Premium+ only.
 * Push news updates (10 min before): all approved users (Free/Premium/VIP).
 * No notifications on weekends (Africa/Nairobi) — forex market closed.
 */
import { InlineKeyboard } from "grammy";
import { pool } from "@workspace/db";
import type { MyBot } from "../index";
import type { BotContext } from "../context";
import { logger } from "../../lib/logger";
import { isOwner } from "../helpers";
import { getAccess } from "./access";

type Impact = "high" | "medium" | "low" | "holiday";

type CalendarEvent = {
  title: string;
  country: string;
  date: Date;
  impact: Impact;
  forecast?: string;
  previous?: string;
  actual?: string;
};

const CACHE_MS = 30 * 60 * 1000;
const cache = new Map<string, { at: number; events: CalendarEvent[] }>();
const preAlertTimers = new Map<string, NodeJS.Timeout>();

function nairobiNow(): Date {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Africa/Nairobi" }));
}

/** Forex market closed Sat/Sun (Africa/Nairobi). No forex notifications on weekends. */
function isWeekendNairobi(date: Date = new Date()): boolean {
  const wd = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Nairobi",
    weekday: "short",
  }).format(date);
  return wd === "Sat" || wd === "Sun";
}

function mapImpact(raw?: string): Impact {
  const s = (raw || "").toLowerCase();
  if (s.includes("high") || s === "red") return "high";
  if (s.includes("medium") || s === "orange") return "medium";
  if (s.includes("holiday")) return "holiday";
  return "low";
}

/** Premium or VIP (or owner) required for interactive forex tools. */
async function isPremiumForexUser(userId: number): Promise<boolean> {
  if (isOwner(userId)) return true;
  try {
    const rec = await getAccess(userId);
    if (!rec?.isApproved || rec.tier === "blocked") return false;
    return rec.tier === "premium" || rec.tier === "vip";
  } catch {
    return false;
  }
}

async function requirePremiumForex(ctx: BotContext): Promise<boolean> {
  const uid = ctx.from?.id;
  if (!uid) return false;
  if (await isPremiumForexUser(uid)) return true;
  const kb = new InlineKeyboard()
    .text("💳 Upgrade to Premium", "sub:panel")
    .row()
    .text("🏠 Menu", "menu:main");
  const text =
    `🔒 *Premium feature*\n━━━━━━━━━━━━━━━━━━\n\n` +
    `Full Forex tools (calendar, filters, deep views) need *Premium* or *VIP*.\n\n` +
    `You still receive *news update alerts* 10 minutes before major releases — those stay open to Free users.`;
  if (ctx.callbackQuery) {
    await ctx.answerCallbackQuery({ text: "Premium required", show_alert: true }).catch(() => {});
    await ctx.editMessageText(text, { parse_mode: "Markdown", reply_markup: kb }).catch(() =>
      ctx.reply(text, { parse_mode: "Markdown", reply_markup: kb }),
    );
  } else {
    await ctx.reply(text, { parse_mode: "Markdown", reply_markup: kb });
  }
  return false;
}

function explainMarketImpact(e: CalendarEvent): string {
  const title = (e.title || "").toLowerCase();
  const country = (e.country || "").toUpperCase();
  const impact = e.impact;

  const pairsHint = (() => {
    if (["USD", "United States", "US"].some((x) => country.includes(x) || title.includes("fed") || title.includes("fomc")))
      return "USD pairs (EURUSD, GBPUSD, USDJPY, XAUUSD)";
    if (["EUR", "EU", "EMU", "Germany"].some((x) => country.includes(x))) return "EUR pairs (EURUSD, EURGBP)";
    if (["GBP", "UK", "United Kingdom"].some((x) => country.includes(x))) return "GBP pairs (GBPUSD, EURGBP)";
    if (["JPY", "Japan"].some((x) => country.includes(x))) return "JPY pairs (USDJPY, EURJPY)";
    if (["AUD", "Australia"].some((x) => country.includes(x))) return "AUD pairs / risk sentiment";
    if (["CAD", "Canada"].some((x) => country.includes(x))) return "CAD pairs (USDCAD), oil-linked moves";
    if (["NZD", "New Zealand"].some((x) => country.includes(x))) return "NZD pairs";
    if (["CNY", "China"].some((x) => country.includes(x))) return "risk currencies & metals (AUD, NZD, XAU)";
    return "related FX pairs and gold";
  })();

  let why = "";
  let how = "";

  if (/non-?farm|nfp|payroll|employment change|jobless|unemployment/.test(title)) {
    why =
      "Jobs data is a core signal for growth and future interest-rate path. Stronger jobs → rate-hike bets; weak jobs → rate-cut bets.";
    how =
      "Hotter-than-forecast usually strengthens the currency; softer data often weakens it. Spreads widen and liquidity can thin for a few minutes.";
  } else if (/cpi|inflation|pce|price index|core inflation/.test(title)) {
    why =
      "Inflation drives central-bank policy. Higher inflation keeps rates higher for longer; cooler inflation supports easing.";
    how =
      "Above-forecast inflation tends to boost the currency short-term; below-forecast often sells it. Expect fast spikes then mean-reversion.";
  } else if (/gdp|growth/.test(title)) {
    why = "GDP is the broad health check of the economy and shapes medium-term rate expectations.";
    how =
      "Stronger growth usually supports the currency; weak growth can weigh on it. Moves are often slower than NFP/CPI but still tradeable.";
  } else if (/interest rate|rate decision|cash rate|refi|fomc|ecb|boe|rba|boj|fed/.test(title)) {
    why =
      "The policy rate is the main driver of currency yield. Hikes attract capital; cuts reduce it.";
    how =
      "A hawkish surprise (higher rates / hawkish tone) strengthens the currency; dovish surprise weakens it. Watch the statement and press conference.";
  } else if (/retail sales|consumer spending|confidence|sentiment|pmi|ism/.test(title)) {
    why = "Spending and business surveys preview growth before hard GDP numbers land.";
    how =
      "Stronger readings support the currency; weak readings can pressure it. Medium-impact prints move markets less than NFP/CPI unless far from forecast.";
  } else if (/trade balance|current account/.test(title)) {
    why = "Trade flows affect currency demand (exports earn FX; imports spend it).";
    how = "A larger surplus / smaller deficit is mildly supportive; the reverse is mildly negative. Often secondary to rates data.";
  } else if (/crude|oil|inventory/.test(title)) {
    why = "Oil shocks hit CAD, NOK and risk appetite; energy costs also feed inflation narratives.";
    how = "Big inventory misses can swing oil and related FX. Risk currencies may move with the oil direction.";
  } else if (/speech|speak|testimony|minutes/.test(title)) {
    why = "Officials can reprice rate expectations without a formal decision.";
    how =
      "Hawkish language → currency bid; dovish language → currency offered. Whipsaws are common if the message is mixed.";
  } else {
    why =
      impact === "high"
        ? "Marked high-impact because the print often shifts rate or growth expectations quickly."
        : impact === "medium"
          ? "Medium-impact: can move markets if it surprises vs forecast, but less than NFP/CPI/rate decisions."
          : "Lower-tier release — usually limited lasting effect unless the number is a large surprise.";
    how =
      "Compare actual vs forecast when released. A clear beat/miss is what triggers the first impulse in price.";
  }

  const impactLine =
    impact === "high"
      ? "🔴 *Why high impact:* markets reprice rates/risk within seconds; spreads and slippage can jump."
      : impact === "medium"
        ? "🟠 *Why medium impact:* can move pairs on a surprise, but usually less violent than NFP/CPI/rates."
        : "🟢 *Lower impact:* noise unless the surprise is extreme.";

  const fc =
    e.forecast || e.previous
      ? `\nConsensus: forecast *${e.forecast ?? "—"}* · previous *${e.previous ?? "—"}*`
      : "";

  return (
    `${impactLine}\n\n` +
    `*How it tends to affect markets*\n${how}\n\n` +
    `*Why traders care*\n${why}\n\n` +
    `*Watch:* ${pairsHint}` +
    fc +
    `\n\n_Not financial advice — manage risk around the release._`
  );
}

async function fetchForexFactory(): Promise<CalendarEvent[]> {
  const url = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    headers: {
      Accept: "application/json",
      "User-Agent": "CrescentBot/1.0 (Forex calendar)",
    },
  });
  if (!res.ok) throw new Error(`ForexFactory feed HTTP ${res.status}`);
  const data = (await res.json()) as Array<{
    title?: string;
    country?: string;
    date?: string;
    impact?: string;
    forecast?: string;
    previous?: string;
  }>;
  if (!Array.isArray(data)) throw new Error("ForexFactory feed: unexpected shape");
  return data
    .map((row) => {
      const d = row.date ? new Date(row.date) : null;
      if (!d || Number.isNaN(d.getTime())) return null;
      return {
        title: row.title || "Event",
        country: row.country || "",
        date: d,
        impact: mapImpact(row.impact),
        forecast: row.forecast,
        previous: row.previous,
      } as CalendarEvent;
    })
    .filter((x): x is CalendarEvent => !!x);
}

async function fetchShowMyTrades(days: number, impact: Impact): Promise<CalendarEvent[]> {
  const url =
    `https://showmytrades.com/api/public/calendar/v1` +
    `?days=${days}&impact=${impact === "high" ? "high" : "medium"}`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    headers: { Accept: "application/json", "User-Agent": "CrescentBot/1.0" },
  });
  if (!res.ok) throw new Error(`calendar HTTP ${res.status}`);
  const data = (await res.json()) as unknown;
  const rows = Array.isArray(data)
    ? data
    : Array.isArray((data as { events?: unknown }).events)
      ? (data as { events: unknown[] }).events
      : [];
  const out: CalendarEvent[] = [];
  for (const raw of rows) {
    const r = raw as Record<string, unknown>;
    const title = String(r.title || r.name || "Event");
    const country = String(r.country || r.currency || "");
    const dateRaw = r.date || r.datetime || r.time;
    const d = dateRaw ? new Date(String(dateRaw)) : null;
    if (!d || Number.isNaN(d.getTime())) continue;
    out.push({
      title,
      country,
      date: d,
      impact: mapImpact(String(r.impact || impact)),
      forecast: r.forecast != null ? String(r.forecast) : undefined,
      previous: r.previous != null ? String(r.previous) : undefined,
    });
  }
  return out;
}

async function fetchPipAtlas(): Promise<CalendarEvent[]> {
  const res = await fetch("https://pipatlas.com/api/calendar", {
    signal: AbortSignal.timeout(15_000),
    headers: { Accept: "application/json", "User-Agent": "CrescentBot/1.0" },
  });
  if (!res.ok) throw new Error(`pipatlas HTTP ${res.status}`);
  const data = (await res.json()) as unknown;
  const rows = Array.isArray(data) ? data : [];
  const out: CalendarEvent[] = [];
  for (const raw of rows) {
    const r = raw as Record<string, unknown>;
    const d = r.date ? new Date(String(r.date)) : null;
    if (!d || Number.isNaN(d.getTime())) continue;
    out.push({
      title: String(r.title || r.event || "Event"),
      country: String(r.country || r.currency || ""),
      date: d,
      impact: mapImpact(String(r.impact || "")),
      forecast: r.forecast != null ? String(r.forecast) : undefined,
      previous: r.previous != null ? String(r.previous) : undefined,
    });
  }
  return out;
}

async function loadEvents(mode: "high" | "week"): Promise<CalendarEvent[]> {
  const key = mode;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.events;

  let events: CalendarEvent[] = [];
  let source = "forexfactory";
  try {
    events = await fetchForexFactory();
  } catch (err) {
    logger.info(
      { err: err instanceof Error ? err.message : String(err) },
      "Forex Factory unavailable — using fallback calendar",
    );
    try {
      events = await fetchShowMyTrades(mode === "week" ? 7 : 2, mode === "high" ? "high" : "medium");
      source = "showmytrades";
    } catch (err2) {
      logger.warn({ err2 }, "showmytrades failed — trying pipatlas");
      events = await fetchPipAtlas();
      source = "pipatlas";
    }
  }

  if (mode === "high") {
    events = events.filter((e) => e.impact === "high");
  }
  events.sort((a, b) => a.date.getTime() - b.date.getTime());
  cache.set(key, { at: Date.now(), events });
  logger.info({ source, mode, count: events.length }, "forex calendar loaded");
  return events;
}

function formatEventLine(e: CalendarEvent): string {
  const t = e.date.toLocaleString("en-GB", {
    timeZone: "Africa/Nairobi",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  const bits = [
    e.actual ? `A:${e.actual}` : null,
    e.forecast ? `F:${e.forecast}` : null,
    e.previous ? `P:${e.previous}` : null,
  ].filter(Boolean);
  return `• ${t} · ${e.country} · ${e.title}${bits.length ? ` (${bits.join(" ")})` : ""}`;
}

export async function openForexNews(ctx: BotContext): Promise<void> {
  if (!(await requirePremiumForex(ctx))) return;
  try {
    const events = await loadEvents("week");
    const upcoming = events.filter((e) => e.date.getTime() >= Date.now() - 60_000).slice(0, 20);
    const body =
      upcoming.length === 0
        ? "No upcoming events loaded."
        : upcoming.map(formatEventLine).join("\n");
    const text =
      `📰 *FOREX CALENDAR* _(Premium)_\n━━━━━━━━━━━━━━━━━━\n\n${body}\n\n_Times: Africa/Nairobi_`;
    const kb = new InlineKeyboard()
      .text("🔴 High impact only", "fxnews:high")
      .row()
      .text("🔄 Refresh", "fxnews:week")
      .text("🏠 Menu", "menu:main");
    if (ctx.callbackQuery) {
      await ctx.editMessageText(text, { parse_mode: "Markdown", reply_markup: kb }).catch(() =>
        ctx.reply(text, { parse_mode: "Markdown", reply_markup: kb }),
      );
    } else {
      await ctx.reply(text, { parse_mode: "Markdown", reply_markup: kb });
    }
  } catch (err) {
    logger.warn({ err }, "openForexNews failed");
    await ctx.reply("Could not load forex calendar right now. Try again shortly.");
  }
}

export function registerForexNewsHandlers(bot: MyBot): void {
  bot.command("fxnews", async (ctx) => {
    await openForexNews(ctx);
  });

  bot.callbackQuery("fxnews:week", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    if (!(await requirePremiumForex(ctx))) return;
    cache.delete("week");
    await openForexNews(ctx);
  });

  bot.callbackQuery("fxnews:high", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    if (!(await requirePremiumForex(ctx))) return;
    try {
      const events = await loadEvents("high");
      const upcoming = events.filter((e) => e.date.getTime() >= Date.now() - 60_000).slice(0, 20);
      const body =
        upcoming.length === 0
          ? "No high-impact events upcoming."
          : upcoming.map(formatEventLine).join("\n");
      await ctx.editMessageText(`🔴 *HIGH IMPACT* _(Premium)_\n━━━━━━━━━━━━━━━━━━\n\n${body}`, {
        parse_mode: "Markdown",
        reply_markup: new InlineKeyboard()
          .text("📅 Full week", "fxnews:week")
          .text("🏠 Menu", "menu:main"),
      });
    } catch (err) {
      logger.warn({ err }, "fxnews high failed");
      await ctx.reply("Could not load high-impact events.");
    }
  });
}

/** News updates (alerts) go to all approved users — Free included. */
async function listNewsUpdateRecipients(): Promise<number[]> {
  const ids = new Set<number>();
  const owner = Number(process.env.BOT_OWNER_ID || "0");
  if (owner) ids.add(owner);
  try {
    const r = await pool.query(
      `SELECT user_id FROM access
       WHERE COALESCE(is_approved, false) = true
         AND COALESCE(tier, 'free') IS DISTINCT FROM 'blocked'`,
    );
    for (const row of r.rows) ids.add(Number(row.user_id));
  } catch (err) {
    logger.warn({ err }, "listNewsUpdateRecipients failed");
  }
  return [...ids];
}

function buildPreAlertMessage(e: CalendarEvent): string {
  const when = e.date.toLocaleString("en-GB", {
    timeZone: "Africa/Nairobi",
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  return (
    `⏰ *NEWS IN 10 MINUTES*\n━━━━━━━━━━━━━━━━━━\n\n` +
    `*${e.country}* — ${e.title}\n` +
    `Time: *${when}* (Nairobi)\n` +
    `Impact: *${e.impact.toUpperCase()}*\n\n` +
    explainMarketImpact(e)
  );
}

function schedulePreAlertsForDay(bot: MyBot, events: CalendarEvent[]): void {
  for (const [, t] of preAlertTimers) clearTimeout(t);
  preAlertTimers.clear();
  const now = Date.now();
  for (const e of events) {
    if (e.impact !== "high" && e.impact !== "medium") continue;
    // Skip events that release on the weekend (Nairobi)
    if (isWeekendNairobi(e.date)) continue;
    const fireAt = e.date.getTime() - 10 * 60 * 1000;
    // Also skip if the 10-min pre-alert itself would fire on weekend
    if (isWeekendNairobi(new Date(fireAt))) continue;
    const delay = fireAt - now;
    if (delay < 5_000 || delay > 36 * 60 * 60 * 1000) continue;
    const key = `${e.date.toISOString()}:${e.title}`;
    const timer = setTimeout(async () => {
      preAlertTimers.delete(key);
      // Safety: never send forex alerts on Sat/Sun even if timer was armed earlier
      if (isWeekendNairobi()) {
        logger.info({ title: e.title }, "forex pre-alert skipped — weekend");
        return;
      }
      const text = buildPreAlertMessage(e);
      const recipients = await listNewsUpdateRecipients();
      for (const userId of recipients) {
        await bot.api
          .sendMessage(userId, text, {
            parse_mode: "Markdown",
            reply_markup: new InlineKeyboard().text("💳 Premium calendar", "sub:panel"),
          })
          .catch(() => {});
      }
      logger.info({ title: e.title, recipients: recipients.length }, "forex 10-min news update sent");
    }, delay);
    preAlertTimers.set(key, timer);
  }
  logger.info({ scheduled: preAlertTimers.size }, "forex 10-min pre-alerts armed");
}

export function startForexNewsDailyScheduler(bot: MyBot): void {
  const scheduleNext = (): void => {
    const n = nairobiNow();
    const next = new Date(n);
    next.setHours(0, 15, 0, 0);
    if (next.getTime() <= n.getTime()) next.setDate(next.getDate() + 1);
    const delay = Math.max(5_000, next.getTime() - n.getTime());
    setTimeout(async () => {
      try {
        if (isWeekendNairobi()) {
          logger.info("forex daily arm skipped — weekend (no forex notifications)");
        } else {
          const events = await loadEvents("week");
          schedulePreAlertsForDay(bot, events);
        }
      } catch (err) {
        logger.error({ err }, "forex daily scheduler failed");
      }
      scheduleNext();
    }, delay);
    logger.info({ nextInMs: delay }, "Next Forex Factory daily digest scheduled (00:15 Nairobi)");
  };
  scheduleNext();

  if (isWeekendNairobi()) {
    logger.info("boot forex pre-alerts skipped — weekend");
  } else {
    loadEvents("week")
      .then((events) => schedulePreAlertsForDay(bot, events))
      .catch((err) => logger.warn({ err }, "boot forex pre-alerts failed"));
  }
}

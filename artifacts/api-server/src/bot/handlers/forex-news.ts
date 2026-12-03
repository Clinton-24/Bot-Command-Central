/**
 * Forex News — calendar + 10-min pre-alerts.
 * Forex Factory primary may 429 on Render; falls back to showmytrades / pipatlas.
 */
import { InlineKeyboard } from "grammy";
import type { MyBot } from "../index";
import type { BotContext } from "../context";
import { logger } from "../../lib/logger";
import { isOwner } from "../helpers";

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
  return new Date(
    new Date().toLocaleString("en-US", { timeZone: "Africa/Nairobi" }),
  );
}

function mapImpact(raw?: string): Impact {
  const s = (raw || "").toLowerCase();
  if (s.includes("high") || s === "red") return "high";
  if (s.includes("medium") || s === "orange") return "medium";
  if (s.includes("holiday")) return "holiday";
  return "low";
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
  try {
    const events = await loadEvents("week");
    const upcoming = events.filter((e) => e.date.getTime() >= Date.now() - 60_000).slice(0, 20);
    const body =
      upcoming.length === 0
        ? "No upcoming events loaded."
        : upcoming.map(formatEventLine).join("\n");
    const text = `📰 *FOREX CALENDAR*\n━━━━━━━━━━━━━━━━━━\n\n${body}\n\n_Times: Africa/Nairobi_`;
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
    cache.delete("week");
    await openForexNews(ctx);
  });

  bot.callbackQuery("fxnews:high", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    try {
      const events = await loadEvents("high");
      const upcoming = events.filter((e) => e.date.getTime() >= Date.now() - 60_000).slice(0, 20);
      const body =
        upcoming.length === 0
          ? "No high-impact events upcoming."
          : upcoming.map(formatEventLine).join("\n");
      await ctx.editMessageText(
        `🔴 *HIGH IMPACT*\n━━━━━━━━━━━━━━━━━━\n\n${body}`,
        {
          parse_mode: "Markdown",
          reply_markup: new InlineKeyboard()
            .text("📅 Full week", "fxnews:week")
            .text("🏠 Menu", "menu:main"),
        },
      );
    } catch (err) {
      logger.warn({ err }, "fxnews high failed");
      await ctx.reply("Could not load high-impact events.");
    }
  });
}

async function listAlertRecipients(): Promise<number[]> {
  const ids = new Set<number>();
  try {
    const owner = Number(process.env.BOT_OWNER_ID || "0");
    if (owner) ids.add(owner);
  } catch {
    /* ignore */
  }
  return [...ids];
}

function schedulePreAlertsForDay(bot: MyBot, events: CalendarEvent[]): void {
  for (const [, t] of preAlertTimers) clearTimeout(t);
  preAlertTimers.clear();
  const now = Date.now();
  for (const e of events) {
    if (e.impact !== "high" && e.impact !== "medium") continue;
    const fireAt = e.date.getTime() - 10 * 60 * 1000;
    const delay = fireAt - now;
    if (delay < 5_000 || delay > 36 * 60 * 60 * 1000) continue;
    const key = `${e.date.toISOString()}:${e.title}`;
    const timer = setTimeout(async () => {
      preAlertTimers.delete(key);
      const text =
        `⏰ *10 min* — ${e.country} ${e.title}\n` +
        `_Impact: ${e.impact}_`;
      for (const userId of await listAlertRecipients()) {
        await bot.api.sendMessage(userId, text, { parse_mode: "Markdown" }).catch(() => {});
      }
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
        const events = await loadEvents("week");
        schedulePreAlertsForDay(bot, events);
      } catch (err) {
        logger.error({ err }, "forex daily scheduler failed");
      }
      scheduleNext();
    }, delay);
    logger.info({ nextInMs: delay }, "Next Forex Factory daily digest scheduled (00:15 Nairobi)");
  };
  scheduleNext();

  loadEvents("week")
    .then((events) => schedulePreAlertsForDay(bot, events))
    .catch((err) => logger.warn({ err }, "boot forex pre-alerts failed"));
}

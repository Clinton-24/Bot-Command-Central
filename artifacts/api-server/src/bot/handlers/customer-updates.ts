/**
 * Customer-facing product updates (not owner/dev changelog).
 * - One-shot on deploy when CUSTOMER_UPDATE_ID changes
 * - Owner can resend anytime with /customerupdate
 */
import { InlineKeyboard } from "grammy";
import { and, eq, ne, or } from "drizzle-orm";
import { db, accessTable, pool } from "@workspace/db";
import type { MyBot } from "../index";
import { isOwner } from "../helpers";
import { logger } from "../../lib/logger";

/** Bump this string whenever you want the one-shot deploy broadcast to fire again */
export const CUSTOMER_UPDATE_ID = "2026-12-09-bias-vix-protocols";

const KV_KEY = "customer_update_last_id";

function customerUpdateText(): string {
  return (
    `🌙 *Crescent — What's new*\n` +
    `━━━━━━━━━━━━━━━━━━\n\n` +
    `Fresh tools are live. Here's what you can use and how:\n\n` +
    `*1) Protocols (personal menu)*\n` +
    `Tell the bot what you use it for — Forex, Trading, Shop, AI, etc.\n` +
    `Your main menu will only show those tools.\n` +
    `→ Tap *Protocols* or send /protocols\n\n` +
    `*2) XAUUSD Bias Engine* _(Premium / VIP)_\n` +
    `Multi-layer gold bias: structure + Fib, volume profile, GEX, 15m confirmation.\n` +
    `→ Send /bias for BUY / SELL / WAIT + entry, SL, TP1–TP3\n\n` +
    `*3) VIX Fear & Greed* _(Premium / VIP)_\n` +
    `Market regime monitor + daily summary ~08:00 EAT.\n` +
    `Impulse alerts when risk shifts hard.\n` +
    `→ Send /vix for a live snapshot\n\n` +
    `*4) Plans & access*\n` +
    `Upgrade for full trading stack and higher AI limits.\n` +
    `→ Tap *Plans* or /plans\n\n` +
    `*Quick tips*\n` +
    `• /menu — home\n` +
    `• /fxnews — economic calendar (news stays available)\n` +
    `• /exit — leave Crescent chat mode\n\n` +
    `_Tap a button below to jump in._`
  );
}

function customerUpdateKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("📋 Protocols", "proto:panel")
    .text("🥇 Gold bias", "cus:bias")
    .row()
    .text("📊 VIX", "cus:vix")
    .text("📰 Forex news", "menu:fxnews")
    .row()
    .text("💳 Plans", "sub:panel")
    .text("🏠 Menu", "menu:main");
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

async function getKv(key: string): Promise<string | null> {
  try {
    await ensureKv();
    const r = await pool.query(`SELECT value FROM bot_kv WHERE key = $1 LIMIT 1`, [key]);
    return (r.rows[0]?.value as string | undefined) ?? null;
  } catch {
    return null;
  }
}

async function setKv(key: string, value: string): Promise<void> {
  await ensureKv();
  await pool.query(
    `INSERT INTO bot_kv (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [key, value],
  );
}

async function approvedCustomerIds(): Promise<number[]> {
  try {
    const rows = await db
      .select({ userId: accessTable.userId, tier: accessTable.tier, isApproved: accessTable.isApproved })
      .from(accessTable)
      .where(and(eq(accessTable.isApproved, true), ne(accessTable.tier, "blocked")));
    return rows.map((r) => Number(r.userId)).filter((id) => Number.isFinite(id) && id > 0);
  } catch (err) {
    logger.warn({ err }, "approvedCustomerIds failed");
    return [];
  }
}

export async function broadcastCustomerUpdate(
  bot: MyBot,
  opts?: { force?: boolean },
): Promise<{ sent: number; failed: number; skipped: boolean }> {
  if (!opts?.force) {
    const last = await getKv(KV_KEY);
    if (last === CUSTOMER_UPDATE_ID) {
      logger.info({ id: CUSTOMER_UPDATE_ID }, "Customer update already sent — skip");
      return { sent: 0, failed: 0, skipped: true };
    }
  }

  const text = customerUpdateText();
  const kb = customerUpdateKeyboard();
  const ids = await approvedCustomerIds();
  let sent = 0;
  let failed = 0;

  for (const id of ids) {
    try {
      await bot.api.sendMessage(id, text, { parse_mode: "Markdown", reply_markup: kb });
      sent++;
    } catch {
      try {
        await bot.api.sendMessage(id, text.replace(/[*_`]/g, ""), { reply_markup: kb });
        sent++;
      } catch {
        failed++;
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  await setKv(KV_KEY, CUSTOMER_UPDATE_ID);
  logger.info({ sent, failed, total: ids.length, id: CUSTOMER_UPDATE_ID }, "Customer update broadcast done");
  return { sent, failed, skipped: false };
}

export function registerCustomerUpdateHandlers(bot: MyBot): void {
  // Deep-link style buttons for customers who may lack slash habits
  bot.callbackQuery("cus:bias", async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.reply("Run /bias for the live XAUUSD confluence card (Premium / VIP).");
  });

  bot.callbackQuery("cus:vix", async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.reply("Run /vix for the live Fear & Greed / regime snapshot (Premium / VIP).");
  });

  bot.command("customerupdate", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.reply("Owner only.");
      return;
    }
    await ctx.reply("Broadcasting customer update…");
    const res = await broadcastCustomerUpdate(bot, { force: true });
    await ctx.reply(`Done. Sent ${res.sent}, failed ${res.failed}.`);
  });
}

/** Call once after bot is ready (e.g. from server boot). Non-blocking safe. */
export function scheduleCustomerUpdateBroadcast(bot: MyBot): void {
  setTimeout(() => {
    void broadcastCustomerUpdate(bot, { force: false }).catch((err) =>
      logger.warn({ err }, "Customer update broadcast failed"),
    );
  }, 25_000);
}

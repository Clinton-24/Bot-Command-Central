/**
 * Customer-facing product updates (not owner/dev changelog).
 * - One-shot on deploy when CUSTOMER_UPDATE_ID changes
 * - Owner can resend anytime with /customerupdate
 */
import { InlineKeyboard } from "grammy";
import { and, eq, ne } from "drizzle-orm";
import { db, accessTable, pool } from "@workspace/db";
import type { MyBot } from "../index";
import { isOwner } from "../helpers";
import { logger } from "../../lib/logger";

/** Bump this string whenever you want the one-shot deploy broadcast to fire again */
export const CUSTOMER_UPDATE_ID = "2026-12-09-bias-vix-v2";

const KV_KEY = "customer_update_last_id";

function customerUpdateText(): string {
  return (
    `🌙 *Crescent — What's new*\n` +
    `━━━━━━━━━━━━━━━━━━\n\n` +
    `Here's what you can use right now:\n\n` +
    `*1) XAUUSD Bias Engine* _(Premium / VIP)_\n` +
    `Gold multi-layer bias: structure, Fib zones, volume profile, GEX, and short-timeframe confirmation.\n` +
    `→ Send /bias for BUY / SELL / WAIT plus entry, SL, TP1–TP3\n\n` +
    `*2) VIX Fear & Greed* _(Premium / VIP)_\n` +
    `Market regime monitor + daily summary around 08:00 EAT.\n` +
    `Impulse alerts when risk shifts hard.\n` +
    `→ Send /vix for a live snapshot\n\n` +
    `*3) Forex news*\n` +
    `Economic calendar and event context.\n` +
    `→ Tap *Forex news* or /fxnews\n\n` +
    `*4) Plans*\n` +
    `Upgrade for the full trading stack and higher AI limits.\n` +
    `→ Tap *Plans* or /plans\n\n` +
    `*Quick tips*\n` +
    `• /menu — home\n` +
    `• /exit — leave Crescent chat mode\n\n` +
    `_Your available buttons are set by the account owner. Tap below to jump in._`
  );
}

function customerUpdateKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("🥇 Gold bias", "cus:bias")
    .text("📊 VIX", "cus:vix")
    .row()
    .text("📰 Forex news", "menu:fxnews")
    .text("💳 Plans", "sub:panel")
    .row()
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

export function scheduleCustomerUpdateBroadcast(bot: MyBot): void {
  setTimeout(() => {
    void broadcastCustomerUpdate(bot, { force: false }).catch((err) =>
      logger.warn({ err }, "Customer update broadcast failed"),
    );
  }, 25_000);
}

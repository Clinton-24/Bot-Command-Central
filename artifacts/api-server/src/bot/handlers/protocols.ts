/**
 * Customer protocols — user states why they use the bot;
 * main menu only shows buttons for selected categories.
 */
import { InlineKeyboard } from "grammy";
import { eq } from "drizzle-orm";
import { db, accessTable } from "@workspace/db";
import type { MyBot } from "../index";
import type { BotContext } from "../context";
import { isOwner } from "../helpers";
import { logger } from "../../lib/logger";

export type ProtocolKey =
  | "forex"
  | "trading"
  | "shop"
  | "cards"
  | "social"
  | "meetings"
  | "crescent";

export const PROTOCOL_META: Record<
  ProtocolKey,
  { label: string; emoji: string; hint: string }
> = {
  forex: { label: "Forex / News", emoji: "📰", hint: "Economic calendar & FX alerts" },
  trading: { label: "Trading", emoji: "📈", hint: "Sessions, strategy, alerts" },
  shop: { label: "Shop", emoji: "🛍️", hint: "Products & orders" },
  cards: { label: "Card tools", emoji: "💳", hint: "CHK · RZP · BIN · GEN" },
  social: { label: "Social tools", emoji: "📥", hint: "IG · TikTok helpers" },
  meetings: { label: "Meetings", emoji: "📅", hint: "Schedule & reminders" },
  crescent: { label: "Crescent AI", emoji: "🤖", hint: "Chat, briefing, images" },
};

const ALL_KEYS = Object.keys(PROTOCOL_META) as ProtocolKey[];

export function parseProtocols(raw: string | null | undefined): ProtocolKey[] {
  if (!raw?.trim()) return [];
  const set = new Set<ProtocolKey>();
  for (const part of raw.split(/[,|\s]+/)) {
    const k = part.trim().toLowerCase() as ProtocolKey;
    if (ALL_KEYS.includes(k)) set.add(k);
  }
  return [...set];
}

export function serializeProtocols(keys: ProtocolKey[]): string {
  return [...new Set(keys)].join(",");
}

/** Map free-text reason → protocol keys */
export function detectProtocolsFromText(text: string): ProtocolKey[] {
  const t = text.toLowerCase();
  const found = new Set<ProtocolKey>();
  const rules: Array<{ key: ProtocolKey; words: string[] }> = [
    { key: "forex", words: ["forex", "fx", "currency", "nfp", "cpi", "xau", "gold news", "economic calendar", "pairs", "eurusd", "gbpusd"] },
    { key: "trading", words: ["trad", "session", "london open", "nas100", "us30", "strategy", "signals", "mt4", "mt5"] },
    { key: "shop", words: ["shop", "buy", "product", "order", "purchase", "store"] },
    { key: "cards", words: ["card", "chk", "bin", "rzp", "cc ", "credit"] },
    { key: "social", words: ["social", "instagram", "tiktok", "ig ", "tt "] },
    { key: "meetings", words: ["meeting", "calendar", "schedule", "appointment"] },
    { key: "crescent", words: ["crescent", "ai", "chatbot", "assistant", "imagine", "briefing"] },
  ];
  for (const r of rules) {
    if (r.words.some((w) => t.includes(w))) found.add(r.key);
  }
  // Forex intent usually needs trading tools too
  if (found.has("forex") && !found.has("trading")) found.add("trading");
  return [...found];
}

export async function getUserProtocols(userId: number): Promise<ProtocolKey[]> {
  if (isOwner(userId)) return [...ALL_KEYS];
  try {
    const [row] = await db.select().from(accessTable).where(eq(accessTable.userId, userId));
    // protocols column may be undefined until migration — use (row as any)
    const raw = (row as { protocols?: string | null } | undefined)?.protocols;
    return parseProtocols(raw);
  } catch (err) {
    logger.warn({ err, userId }, "getUserProtocols failed");
    return [];
  }
}

export async function setUserProtocols(userId: number, keys: ProtocolKey[]): Promise<void> {
  const value = serializeProtocols(keys);
  try {
    await db
      .insert(accessTable)
      .values({
        userId,
        tier: "free",
        isApproved: false,
        isPending: true,
        protocols: value,
      } as Record<string, unknown>)
      .onConflictDoUpdate({
        target: accessTable.userId,
        set: { protocols: value } as Record<string, unknown>,
      });
  } catch (err) {
    // Fallback if drizzle schema lag: raw SQL
    logger.warn({ err }, "setUserProtocols drizzle failed — trying SQL");
    const { pool } = await import("@workspace/db");
    await pool.query(
      `INSERT INTO access (user_id, tier, is_approved, is_pending, protocols)
       VALUES ($1, 'free', false, true, $2)
       ON CONFLICT (user_id) DO UPDATE SET protocols = EXCLUDED.protocols`,
      [userId, value],
    );
  }
}

export function userHasProtocol(protocols: ProtocolKey[], key: ProtocolKey): boolean {
  return protocols.includes(key);
}

function protocolsKeyboard(selected: ProtocolKey[]): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const key of ALL_KEYS) {
    const meta = PROTOCOL_META[key];
    const on = selected.includes(key);
    kb.text(`${on ? "✅" : "⬜"} ${meta.emoji} ${meta.label}`, `proto:toggle:${key}`).row();
  }
  kb.text("✍️ Describe my goal", "proto:describe")
    .row()
    .text("💾 Save & open menu", "proto:save")
    .text("🏠 Menu", "menu:main");
  return kb;
}

function protocolsText(selected: ProtocolKey[]): string {
  const lines = selected.length
    ? selected.map((k) => `• ${PROTOCOL_META[k].emoji} ${PROTOCOL_META[k].label}`).join("\n")
    : "_None selected yet — pick categories or describe your goal._";
  return (
    `📋 *Your protocols*\n━━━━━━━━━━━━━━━━━━\n\n` +
    `Tell the bot what you use it for. Your menu will only show those tools.\n\n` +
    `*Active:*\n${lines}\n\n` +
    `Toggle categories below, or describe your goal in one message.`
  );
}

export async function openProtocolsPanel(ctx: BotContext): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;
  if (isOwner(userId)) {
    await ctx.reply("👑 Owner sees every category — protocols are for customers.");
    return;
  }
  const selected = await getUserProtocols(userId);
  const text = protocolsText(selected);
  const kb = protocolsKeyboard(selected);
  try {
    if (ctx.callbackQuery) {
      await ctx.editMessageText(text, { parse_mode: "Markdown", reply_markup: kb });
    } else {
      await ctx.reply(text, { parse_mode: "Markdown", reply_markup: kb });
    }
  } catch {
    await ctx.reply(text.replace(/[*_`]/g, ""), { reply_markup: kb });
  }
}

export function registerProtocolsHandlers(bot: MyBot): void {
  bot.command("protocols", async (ctx) => {
    await openProtocolsPanel(ctx);
  });

  bot.callbackQuery("proto:panel", async (ctx) => {
    await ctx.answerCallbackQuery();
    await openProtocolsPanel(ctx);
  });

  bot.callbackQuery(/^proto:toggle:(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const userId = ctx.from?.id;
    if (!userId || isOwner(userId)) return;
    const key = ctx.match![1] as ProtocolKey;
    if (!ALL_KEYS.includes(key)) return;
    let selected = await getUserProtocols(userId);
    if (selected.includes(key)) selected = selected.filter((k) => k !== key);
    else selected = [...selected, key];
    // staging in session until save — still persist toggles live for simplicity
    await setUserProtocols(userId, selected);
    const text = protocolsText(selected);
    const kb = protocolsKeyboard(selected);
    await ctx.editMessageText(text, { parse_mode: "Markdown", reply_markup: kb }).catch(() => {});
  });

  bot.callbackQuery("proto:describe", async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.pendingAction = "proto:describe";
    await ctx.reply(
      "✍️ Send one short message about why you use this bot.\n\n" +
        "Example: *I only need forex news and gold trading alerts*",
      { parse_mode: "Markdown" },
    );
  });

  bot.callbackQuery("proto:save", async (ctx) => {
    await ctx.answerCallbackQuery("Saved");
    const userId = ctx.from?.id;
    if (!userId) return;
    const selected = await getUserProtocols(userId);
    if (!selected.length) {
      await ctx.reply("Pick at least one category (or describe your goal) before saving.");
      return;
    }
    const { sendMainMenu } = await import("./menu");
    await ctx.reply(
      `✅ Protocols saved.\nYou will only see: ${selected.map((k) => PROTOCOL_META[k].label).join(", ")}`,
    );
    await sendMainMenu(ctx);
  });
}

/** Handle free-text protocol description from pendingAction */
export async function processProtocolDescribe(ctx: BotContext, text: string): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;
  const detected = detectProtocolsFromText(text);
  if (!detected.length) {
    await ctx.reply(
      "Could not map that to a category. Try mentioning: forex, trading, shop, cards, social, meetings, or AI.",
    );
    return;
  }
  await setUserProtocols(userId, detected);
  ctx.session.pendingAction = undefined;
  await ctx.reply(
    `✅ Detected protocols:\n` +
      detected.map((k) => `• ${PROTOCOL_META[k].emoji} ${PROTOCOL_META[k].label}`).join("\n") +
      `\n\nYour menu is filtered. Change anytime with /protocols`,
  );
  const { sendMainMenu } = await import("./menu");
  await sendMainMenu(ctx);
}

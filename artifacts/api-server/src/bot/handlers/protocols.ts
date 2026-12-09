/**
 * User focus protocols — OWNER ONLY assignment.
 * Customers never self-edit; menu is filtered by owner-set protocols.
 */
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

/** Map free-text reason → protocol keys (owner tooling) */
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
  if (found.has("forex") && !found.has("trading")) found.add("trading");
  return [...found];
}

export async function getUserProtocols(userId: number): Promise<ProtocolKey[]> {
  if (isOwner(userId)) return [...ALL_KEYS];
  try {
    const [row] = await db.select().from(accessTable).where(eq(accessTable.userId, userId));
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

async function denyCustomerProtocols(ctx: BotContext): Promise<void> {
  await ctx.reply(
    "Focus / protocols are set by the owner only.\n\n" +
      "Your menu shows the categories assigned to your account. Contact support if you need a change.",
  );
}

export function registerProtocolsHandlers(bot: MyBot): void {
  bot.command("protocols", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await denyCustomerProtocols(ctx);
      return;
    }
    await ctx.reply(
      "👑 *Owner — set customer focus*\n\n" +
        "Use the access panel:\n" +
        "• /access → pick user → *Edit focus*\n" +
        "• or /setprotocols <userId> forex,trading,shop\n\n" +
        "Customers cannot change their own protocols.",
      { parse_mode: "Markdown" },
    );
  });

  bot.callbackQuery("proto:panel", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await denyCustomerProtocols(ctx);
      return;
    }
    await ctx.reply("Use /access → user → Edit focus to change a customer’s protocols.");
  });

  // Legacy customer callbacks — hard deny
  bot.callbackQuery(/^proto:toggle:(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Owner only" });
    if (!ctx.from || !isOwner(ctx.from.id)) await denyCustomerProtocols(ctx);
  });

  bot.callbackQuery("proto:describe", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Owner only" });
    if (!ctx.from || !isOwner(ctx.from.id)) await denyCustomerProtocols(ctx);
  });

  bot.callbackQuery("proto:save", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Owner only" });
    if (!ctx.from || !isOwner(ctx.from.id)) await denyCustomerProtocols(ctx);
  });
}

/** Owner free-text focus (if pendingAction set from access flow) — not for customers */
export async function processProtocolDescribe(ctx: BotContext, text: string): Promise<void> {
  if (!ctx.from || !isOwner(ctx.from.id)) {
    ctx.session.pendingAction = undefined;
    await denyCustomerProtocols(ctx);
    return;
  }
  void text;
  ctx.session.pendingAction = undefined;
  await ctx.reply("Use /setprotocols <userId> key1,key2 or Access → Edit focus.");
}

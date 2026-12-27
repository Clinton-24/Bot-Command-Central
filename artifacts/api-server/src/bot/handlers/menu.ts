import { InlineKeyboard } from "grammy";
import type { MyBot } from "../index";
import type { BotContext } from "../context";
import { processChk, processRzp, processBin, processGen } from "./cards";
import { processSocial } from "./social";
import { processMeetingInput } from "./meetings";
import { handleHexagonMessage, logGroupMessage } from "./hexagon";
import { processBankLogInput } from "./dblogs";
import { processAccessInput, checkAccess, handleInviteCode } from "./access";
import { draftEmail } from "./email";
import { processHexInput } from "./hex";
import { logger } from "../../lib/logger";
import { isOwner } from "../helpers";
import { setCrescentFocus } from "../crescent-focus";

export async function mainMenuKeyboard(userId?: number): Promise<InlineKeyboard> {
  const kb = new InlineKeyboard();
  const owner = !!(userId && isOwner(userId));

  let protocols: string[] = [];
  if (userId && !owner) {
    try {
      const { getUserProtocols } = await import("./protocols");
      protocols = await getUserProtocols(userId);
    } catch {
      protocols = [];
    }
  }

  const show = (key: string) => owner || protocols.includes(key);

  if (!owner && protocols.length === 0) {
    // Default free menu: Crescent + limited shop + cards + plans
    kb.text("🤖 Crescent AI", "menu:hexagon")
      .text("🛍️ Shop", "cardshop:main")
      .row()
      .text("💳 Card Tools", "menu:cards")
      .text("💳 Plans", "sub:panel")
      .row()
      .text("❓ Help", "menu:help");
    return kb;
  }

  const row1: Array<[string, string]> = [];
  if (show("shop")) row1.push(["🛍️ Shop", "cardshop:main"]);
  if (show("cards")) row1.push(["💳 Card Tools", "menu:cards"]);
  if (row1.length === 1) kb.text(row1[0]![0], row1[0]![1]).row();
  else if (row1.length === 2) kb.text(row1[0]![0], row1[0]![1]).text(row1[1]![0], row1[1]![1]).row();

  const row2: Array<[string, string]> = [];
  if (show("social")) row2.push(["📥 Social Tools", "menu:social"]);
  if (show("meetings")) row2.push(["📅 Meetings", "menu:meetings"]);
  if (row2.length === 1) kb.text(row2[0]![0], row2[0]![1]).row();
  else if (row2.length === 2) kb.text(row2[0]![0], row2[0]![1]).text(row2[1]![0], row2[1]![1]).row();

  const row3: Array<[string, string]> = [];
  if (show("crescent")) row3.push(["🤖 Crescent AI", "menu:hexagon"]);
  if (show("trading")) row3.push(["📈 Trading", "menu:trading"]);
  if (row3.length === 1) kb.text(row3[0]![0], row3[0]![1]).row();
  else if (row3.length === 2) kb.text(row3[0]![0], row3[0]![1]).text(row3[1]![0], row3[1]![1]).row();

  if (show("forex")) kb.text("📰 Forex News", "menu:fxnews");
  kb.text("💳 Plans", "sub:panel").row();
  kb.text("❓ Help", "menu:help");
  if (owner) {
    kb.row().text("👑 Owner", "menu:owner");
  }
  return kb;
}

function cardsMenuKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("CHK", "cards:chk")
    .text("RZP", "cards:rzp")
    .row()
    .text("BIN", "cards:bin")
    .text("GEN", "cards:gen")
    .row()
    .text("🏠 Main Menu", "menu:main");
}

function socialMenuKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("IG", "social:ig")
    .text("TT", "social:tt")
    .row()
    .text("🏠 Main Menu", "menu:main");
}

function meetingsMenuKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("New meeting", "meetings:new")
    .text("List", "meetings:list")
    .row()
    .text("🏠 Main Menu", "menu:main");
}

export async function sendMainMenu(ctx: BotContext): Promise<void> {
  const userId = ctx.from?.id;
  const kb = await mainMenuKeyboard(userId);
  await ctx.reply("🏠 *Main Menu*\nChoose a category:", {
    parse_mode: "Markdown",
    reply_markup: kb,
  });
}

export function registerMenuHandlers(bot: MyBot): void {
  bot.on("message", async (ctx, next) => {
    try {
      if (ctx.chat?.type !== "private") {
        if (ctx.message?.text || ctx.message?.caption) {
          void logGroupMessage(ctx).catch(() => {});
        }
        return next();
      }
      const text = (ctx.message?.text ?? ctx.message?.caption ?? "").trim();
      if (text.startsWith("/")) {
        const cmd = text.split(/\s+/)[0]?.toLowerCase() ?? "";
        if (cmd === "/exit") {
          const { disableCrescentChat } = await import("./hexagon");
          disableCrescentChat(ctx);
          ctx.session.crescentMode = false;
          ctx.session.pendingAction = undefined;
          await ctx.reply("👋 Left Crescent chat mode.");
          return;
        }
        return next();
      }

      const action = ctx.session.pendingAction;
      // Photos / image files must reach hexagon vision handlers — do NOT strip to caption-only text
      const hasPhoto = Array.isArray(ctx.message?.photo) && ctx.message.photo.length > 0;
      const doc = ctx.message?.document;
      const docMime = (doc?.mime_type ?? "").toLowerCase();
      const docName = (doc?.file_name ?? "").toLowerCase();
      const hasImageDoc =
        !!doc &&
        (docMime.startsWith("image/") || /\.(jpe?g|png|webp|gif|bmp)$/i.test(docName));
      if (hasPhoto || hasImageDoc) {
        return next();
      }
      if (ctx.session.crescentMode || action === "hexagon:input" || action === "hexagon:imagine") {
        // Empty body (e.g. sticker) — ignore without killing mode
        if (!text) return;
        const { enableCrescentChat } = await import("./hexagon");
        enableCrescentChat(ctx);
        await handleHexagonMessage(ctx, text);
        return;
      }
    } catch (err) {
      logger.error({ err }, "menu message middleware error");
    }
    return next();
  });

  bot.callbackQuery("menu:main", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    setCrescentFocus(ctx, "general");
    await sendMainMenu(ctx);
  });

  bot.callbackQuery("menu:cards", async (ctx) => {
    await ctx.answerCallbackQuery();
    setCrescentFocus(ctx, "cards");
    await ctx.reply("💳 *Card Tools*", {
      parse_mode: "Markdown",
      reply_markup: cardsMenuKeyboard(),
    });
  });

  bot.callbackQuery("menu:social", async (ctx) => {
    await ctx.answerCallbackQuery();
    setCrescentFocus(ctx, "social");
    await ctx.reply("📥 *Social Tools*", {
      parse_mode: "Markdown",
      reply_markup: socialMenuKeyboard(),
    });
  });

  bot.callbackQuery("menu:meetings", async (ctx) => {
    await ctx.answerCallbackQuery();
    setCrescentFocus(ctx, "meetings");
    await ctx.reply("📅 *Meetings*", {
      parse_mode: "Markdown",
      reply_markup: meetingsMenuKeyboard(),
    });
  });

  bot.callbackQuery("menu:hexagon", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!ctx.session.crescentFocus) setCrescentFocus(ctx, "general");
    const { enableCrescentChat } = await import("./hexagon");
    enableCrescentChat(ctx);
    await ctx.reply(
      `🤖 *Crescent AI*\nMode: *${ctx.session.crescentFocus ?? "general"}*\n\nSend a message. /exit to leave.`,
      { parse_mode: "Markdown" },
    );
  });

  bot.callbackQuery("crescent:exit", async (ctx) => {
    await ctx.answerCallbackQuery();
    const { disableCrescentChat } = await import("./hexagon");
    disableCrescentChat(ctx);
    ctx.session.crescentMode = false;
    ctx.session.pendingAction = undefined;
    await ctx.reply("👋 Left Crescent chat mode.");
  });

  bot.callbackQuery("menu:fxnews", async (ctx) => {
    await ctx.answerCallbackQuery();
    setCrescentFocus(ctx, "forex");
    if (ctx.from && !isOwner(ctx.from.id)) {
      const { getUserProtocols } = await import("./protocols");
      const p = await getUserProtocols(ctx.from.id);
      if (p.length > 0 && !p.includes("forex") && !p.includes("trading")) {
        await ctx.reply("This category is not enabled on your account. Contact the owner if you need access.");
        return;
      }
    }
    const { openForexNews } = await import("./forex-news");
    await openForexNews(ctx);
  });

  bot.callbackQuery("menu:trading", async (ctx) => {
    await ctx.answerCallbackQuery();
    setCrescentFocus(ctx, "trading");
    if (ctx.from && !isOwner(ctx.from.id)) {
      const { getUserProtocols } = await import("./protocols");
      const p = await getUserProtocols(ctx.from.id);
      if (p.length > 0 && !p.includes("trading") && !p.includes("forex")) {
        await ctx.reply("This category is not enabled on your account. Contact the owner if you need access.");
        return;
      }
    }
    const { openTradingPanel } = await import("./trading");
    await openTradingPanel(ctx);
  });

  bot.callbackQuery("menu:help", async (ctx) => {
    await ctx.answerCallbackQuery();
    const uid = ctx.from?.id;
    const owner = uid != null && isOwner(uid);

    let help =
      `❓ *USER COMMANDS*\n━━━━━━━━━━━━━━━━━━\n\n` +
      `*General*\n` +
      `/start · /menu · /help\n` +
      `/plans — Subscription plans\n\n` +
      `*Crescent AI*\n` +
      `/crescent · /imagine · /briefing · /exit\n\n` +
      `*Shop*\n` +
      `/shop · /buy · /orders · /myorders\n\n` +
      `*Trading (Premium / VIP)*\n` +
      `/trading — full desk\n` +
      `/bias — XAUUSD bias\n` +
      `/vix — regime (on demand)\n` +
      `/vol · /spread · /greeks · /iv\n` +
      `/fxnews — economic calendar\n` +
      `/journal — trade journal\n\n` +
      `*Reminders*\n` +
      `/remind · /reminders · /digest\n\n` +
      `_Market push alerts only on major regime changes._`;

    if (owner) {
      help +=
        `\n\n🛠 *ADMIN COMMANDS*\n━━━━━━━━━━━━━━━━━━\n\n` +
        `/setgex · /setiv\n` +
        `/kill · /unkill\n` +
        `Owner tools: tiers, protocols, trader approvals, payments\n`;
    }

    try {
      await ctx.editMessageText(help, {
        parse_mode: "Markdown",
        reply_markup: new InlineKeyboard().text("🏠 Main Menu", "menu:main"),
      });
    } catch {
      await ctx.reply(help.replace(/[*_`]/g, ""), {
        reply_markup: new InlineKeyboard().text("🏠 Main Menu", "menu:main"),
      });
    }
  });

  bot.command("menu", async (ctx) => {
    await sendMainMenu(ctx);
  });
}

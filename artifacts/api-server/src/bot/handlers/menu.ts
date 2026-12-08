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

export function mainMenuKeyboard(userId?: number): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text("🛍️ Shop", "cardshop:main")
    .text("💳 Card Tools", "menu:cards")
    .row()
    .text("📥 Social Tools", "menu:social")
    .text("📅 Meetings", "menu:meetings")
    .row();

  kb.text("🤖 Crescent AI", "menu:hexagon")
    .text("📈 Trading", "menu:trading")
    .row()
    .text("📰 Forex News", "menu:fxnews")
    .text("💳 Plans", "sub:panel")
    .row();

  if (userId && isOwner(userId)) {
    kb.text("🔮 Owner Panel", "hex:main")
      .row()
      .text("🗄️ Bank Logs", "dblogs:main")
      .row();
  }

  kb.text("❓ Help", "menu:help");
  return kb;
}

export async function sendMainMenu(ctx: BotContext): Promise<void> {
  ctx.session.crescentMode = false;
  if (ctx.session.pendingAction === "hexagon:input") {
    ctx.session.pendingAction = undefined;
  }

  const userId = ctx.from?.id;
  const name = ctx.from?.first_name ?? "there";
  const owner = userId ? isOwner(userId) : false;

  let accessOk = true;
  if (userId && !owner) {
    try {
      accessOk = await checkAccess(ctx);
    } catch {
      accessOk = true;
    }
  }

  if (!owner && !accessOk) {
    await ctx.reply(
      `🌙 Crescent\n━━━━━━━━━━━━━━━━━━\n\n` +
        `Hey ${name}\nWelcome to God of Credentials.\n\n` +
        `Access required to use the panel.`,
      {
        reply_markup: new InlineKeyboard()
          .text("🔓 Request access", "access:request")
          .row()
          .text("💳 Premium / VIP", "sub:panel"),
      },
    );
    return;
  }

  const text =
    `🌙 *Crescent*\n` +
    `━━━━━━━━━━━━━━━━━━\n\n` +
    `*God of Credentials* — select a service:`;
  const kb = mainMenuKeyboard(ctx.from?.id);
  try {
    if (ctx.callbackQuery) {
      await ctx.editMessageText(text, { parse_mode: "Markdown", reply_markup: kb });
    } else {
      await ctx.reply(text, { parse_mode: "Markdown", reply_markup: kb });
    }
  } catch {
    await ctx.reply(text.replace(/\*/g, ""), { reply_markup: kb });
  }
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
    .text("➕ New", "meetings:new")
    .text("📋 List", "meetings:list")
    .row()
    .text("🏠 Main Menu", "menu:main");
}

export function registerMenuHandlers(bot: MyBot): void {
  bot.on("message:text", async (ctx, next) => {
    if (ctx.chat?.type === "group" || ctx.chat?.type === "supergroup") {
      try {
        await logGroupMessage(ctx);
      } catch (err) {
        logger.warn({ err }, "logGroupMessage failed");
      }
    }
    return next();
  });

  bot.on("message:text", async (ctx, next) => {
    const action = ctx.session.pendingAction;
    const text = ctx.message.text;
    const cmd = text.trim().split(/\s+/)[0]?.toLowerCase() ?? "";

    if (cmd === "/exit" || cmd.startsWith("/exit@") || cmd === "exit") {
      const { disableCrescentChat } = await import("./hexagon");
      disableCrescentChat(ctx);
      ctx.session.crescentMode = false;
      ctx.session.pendingAction = undefined;
      await ctx.reply(
        "👋 Left Crescent chat mode.\n\nI will stay quiet until you open Crescent again (/crescent or Try Crescent).",
      );
      return;
    }
    if (cmd === "/menu" || cmd.startsWith("/menu@")) {
      await sendMainMenu(ctx);
      return;
    }

    if (action?.startsWith("access:")) {
      await processAccessInput(bot, ctx, action, text);
      ctx.session.pendingAction = undefined;
      return;
    }
    if (action?.startsWith("cards:")) {
      if (action === "cards:chk") await processChk(ctx, text);
      else if (action === "cards:rzp") await processRzp(ctx, text);
      else if (action === "cards:bin") await processBin(ctx, text);
      else if (action === "cards:gen") await processGen(ctx, text);
      ctx.session.pendingAction = undefined;
      return;
    }
    if (action?.startsWith("social:")) {
      await processSocial(ctx, action, text);
      ctx.session.pendingAction = undefined;
      return;
    }
    if (action?.startsWith("meetings:")) {
      await processMeetingInput(ctx, action, text);
      ctx.session.pendingAction = undefined;
      return;
    }
    if (action?.startsWith("dblogs:")) {
      await processBankLogInput(ctx, action, text);
      ctx.session.pendingAction = undefined;
      return;
    }
    if (action?.startsWith("hex:")) {
      await processHexInput(ctx, action, text);
      ctx.session.pendingAction = undefined;
      return;
    }
    if (action === "email:draft") {
      await draftEmail(ctx, text);
      ctx.session.pendingAction = undefined;
      return;
    }

    if (text.trim().match(/^[A-Z0-9]{6,12}$/i) && !action) {
      try {
        await handleInviteCode(bot, ctx, text.trim());
        return;
      } catch (err) {
        logger.warn({ err }, "invite code try failed");
      }
    }

    if (ctx.session.crescentMode || action === "hexagon:input" || action === "hexagon:imagine") {
      // Commands must never be answered by the AI model
      if ((text ?? "").trim().startsWith("/")) {
        return next();
      }
      await handleHexagonMessage(ctx, text ?? "");
      return;
    }

    return next();
  });

  bot.callbackQuery("menu:main", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await sendMainMenu(ctx);
  });

  bot.callbackQuery("menu:cards", async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      await ctx.editMessageText("💳 *CARD TOOLS*\n━━━━━━━━━━━━━━━━━━", {
        parse_mode: "Markdown",
        reply_markup: cardsMenuKeyboard(),
      });
    } catch {
      await ctx.reply("💳 CARD TOOLS", { reply_markup: cardsMenuKeyboard() });
    }
  });

  bot.callbackQuery("menu:social", async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      await ctx.editMessageText("📥 *SOCIAL TOOLS*\n━━━━━━━━━━━━━━━━━━", {
        parse_mode: "Markdown",
        reply_markup: socialMenuKeyboard(),
      });
    } catch {
      await ctx.reply("📥 SOCIAL TOOLS", { reply_markup: socialMenuKeyboard() });
    }
  });

  bot.callbackQuery("menu:meetings", async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      await ctx.editMessageText("📅 *MEETINGS*\n━━━━━━━━━━━━━━━━━━", {
        parse_mode: "Markdown",
        reply_markup: meetingsMenuKeyboard(),
      });
    } catch {
      await ctx.reply("📅 MEETINGS", { reply_markup: meetingsMenuKeyboard() });
    }
  });

  bot.callbackQuery("menu:hexagon", async (ctx) => {
    await ctx.answerCallbackQuery();
    const { enableCrescentChat } = await import("./hexagon");
    const { checkCrescentAccess } = await import("./access");
    if (!(await checkCrescentAccess(ctx))) return;
    enableCrescentChat(ctx);
    await ctx.reply("🤖 Crescent chat mode on. Type your message or /crescent for the menu.");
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
    const { openForexNews } = await import("./forex-news");
    await openForexNews(ctx);
  });

  bot.callbackQuery("menu:trading", async (ctx) => {
    await ctx.answerCallbackQuery();
    const { openTradingPanel } = await import("./trading");
    await openTradingPanel(ctx);
  });

  bot.callbackQuery("menu:help", async (ctx) => {
    await ctx.answerCallbackQuery();
    const help =
      `❓ *HELP*\n━━━━━━━━━━━━━━━━━━\n\n` +
      `/start — Welcome\n` +
      `/menu — Main menu\n` +
      `/shop · /buy — open Shop\n` +
      `/crescent — Crescent AI\n` +
      `/briefing — Daily briefing\n` +
      `/imagine — Image generation\n` +
      `/plans — Subscription plans\n` +
      `/trading — Trading desk\n` +
      `/sessions — Your session alerts\n` +
      `/fxnews — Forex economic calendar\n` +
      `/exit — Leave Crescent chat\n` +
      `/id — Your Telegram ID`;
    try {
      await ctx.editMessageText(help, {
        parse_mode: "Markdown",
        reply_markup: new InlineKeyboard().text("🏠 Main Menu", "menu:main"),
      });
    } catch {
      await ctx.reply(help.replace(/\*/g, ""), {
        reply_markup: new InlineKeyboard().text("🏠 Main Menu", "menu:main"),
      });
    }
  });

  bot.command("menu", async (ctx) => {
    await sendMainMenu(ctx);
  });
}

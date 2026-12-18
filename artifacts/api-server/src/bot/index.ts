import { Bot, session } from "grammy";
import type { BotContext, SessionData } from "./context";
import { logger } from "../lib/logger";
import { registerMenuHandlers } from "./handlers/menu";
import { registerShopHandlers, registerShopCallbacks } from "./handlers/shop";
import { registerCardHandlers, registerCardCallbacks } from "./handlers/cards";
import { registerSocialHandlers, registerSocialCallbacks } from "./handlers/social";
import { registerAdminHandlers, registerAdminCallbacks } from "./handlers/admin";
import { registerOwnerHandlers } from "./handlers/owner";
import { registerWelcomeHandler } from "./handlers/welcome";
import { registerGrowthHandlers } from "./handlers/growth";
import { registerAntiSpamHandler } from "./handlers/antispam";
import { registerMeetingHandlers, registerMeetingCallbacks } from "./handlers/meetings";
import { registerHexagonHandlers, registerHexagonCallbacks } from "./handlers/hexagon";
import { registerInlineCrescent } from "./handlers/inline-crescent";
import { registerReminderHandlers, startDailyDigestScheduler, startTwoHourPingScheduler } from "./handlers/reminders";
import { registerBatteryHandlers } from "./handlers/battery";
import { registerEmailHandlers, registerEmailCallbacks } from "./handlers/email";
import { registerHexHandlers, registerHexCallbacks } from "./handlers/hex";
import { registerAccessHandlers } from "./handlers/access";
import { registerProtocolsHandlers } from "./handlers/protocols";
import { registerSubscriptionHandlers } from "./handlers/subscription";
import { startPaymentAutoConfirm } from "./handlers/payment-auto";
import { registerAIAgentHandlers } from "./handlers/ai_agents";
import { registerCardShopHandlers, registerCardShopCallbacks } from "./handlers/cardshop";
import { registerDbLogsHandlers, registerDbLogsCallbacks } from "./handlers/dblogs";
import { registerTradingHandlers } from "./handlers/trading";
import { startTradingAlertScheduler } from "./handlers/trading-sessions";
import { registerForexNewsHandlers, startForexNewsDailyScheduler } from "./handlers/forex-news";
import { registerVixMonitorHandlers, startVixFearGreedMonitor } from "./handlers/vix-monitor";
import { registerXauBiasHandlers, startXauBiasScheduler } from "./handlers/xau-bias";
import { registerOptionsVolHandlers } from "./handlers/options-vol";
import {
  registerCustomerUpdateHandlers,
  scheduleCustomerUpdateBroadcast,
} from "./handlers/customer-updates";
import { killSwitchMiddleware, registerKillHandlers, getKillStatus } from "./handlers/kill";
import { activityAlertMiddleware, registerActivityCommands } from "./handlers/activity";
import { registerBackupHandlers, startBackupJobs } from "./handlers/backup";
import { createPgSessionStorage } from "../lib/session-store";
import { isGmailOAuthAppConfigured } from "../lib/gmail";
import { pool } from "@workspace/db";

export type MyBot = Bot<BotContext>;

let botInstance: MyBot | null = null;

/** Prevent Telegram button spinner hang if a handler forgets answerCallbackQuery */
function autoAnswerCallbacks() {
  return async (ctx: BotContext, next: () => Promise<void>) => {
    if (!ctx.callbackQuery) return next();

    let answered = false;
    const original = ctx.answerCallbackQuery.bind(ctx);
    ctx.answerCallbackQuery = async (params?: Parameters<typeof original>[0]) => {
      answered = true;
      return original(params as any);
    };

    const timer = setTimeout(() => {
      if (!answered) {
        original().catch(() => {});
        answered = true;
      }
    }, 2500);

    try {
      await next();
    } finally {
      clearTimeout(timer);
      if (!answered) {
        await original().catch(() => {});
      }
    }
  };
}

export function createBot(): MyBot {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is required");

  const bot = new Bot<BotContext>(token);
  botInstance = bot;

  bot.use(
    session({
      initial: (): SessionData => ({}),
      storage: createPgSessionStorage(),
      getSessionKey: (ctx) => ctx.from?.id?.toString(),
    }),
  );

  bot.use(killSwitchMiddleware());
  bot.use(autoAnswerCallbacks());
  bot.use(activityAlertMiddleware(bot));
  registerKillHandlers(bot);
  registerActivityCommands(bot);

  bot.command("health", async (ctx) => {
    const kill = getKillStatus();
    let dbOk = false;
    try {
      await pool.query("SELECT 1");
      dbOk = true;
    } catch {
      dbOk = false;
    }
    const uptimeMin = Math.floor(process.uptime() / 60);
    await ctx.reply(
      `🩺 BOT HEALTH\n━━━━━━━━━━━━━━━━━━\n` +
        `Status: ${kill.killed ? "KILLED" : "ok"}\n` +
        `Database: ${dbOk ? "ok" : "error"}\n` +
        `Gmail OAuth: ${isGmailOAuthAppConfigured() ? "configured" : "missing"}\n` +
        `Uptime: ${uptimeMin} min\n` +
        `Time: ${new Date().toISOString()}`,
    );
  });

  registerMenuHandlers(bot);
  registerAntiSpamHandler(bot);
  registerWelcomeHandler(bot);
  registerGrowthHandlers(bot);

  registerCardShopHandlers(bot);
  registerCardShopCallbacks(bot);
  registerShopHandlers(bot);
  registerShopCallbacks(bot);

  registerCardHandlers(bot);
  registerCardCallbacks(bot);

  registerSocialHandlers(bot);
  registerSocialCallbacks(bot);

  registerAdminHandlers(bot);
  registerAdminCallbacks(bot);

  registerMeetingHandlers(bot);
  registerMeetingCallbacks(bot);

  registerHexagonHandlers(bot);
  registerHexagonCallbacks(bot);
  registerInlineCrescent(bot);
  registerBatteryHandlers(bot);
  registerEmailHandlers(bot);
  registerEmailCallbacks(bot);

  registerHexHandlers(bot);
  registerHexCallbacks(bot);
  registerAccessHandlers(bot);
  registerProtocolsHandlers(bot);
  registerTradingHandlers(bot);
  startTradingAlertScheduler(bot);
  registerReminderHandlers(bot);
  registerForexNewsHandlers(bot);
  registerVixMonitorHandlers(bot);
  registerXauBiasHandlers(bot);
  registerOptionsVolHandlers(bot);
  registerCustomerUpdateHandlers(bot);
  registerSubscriptionHandlers(bot);
  startPaymentAutoConfirm(bot);
  registerAIAgentHandlers(bot);
  registerOwnerHandlers(bot);
  registerBackupHandlers(bot);
  registerDbLogsHandlers(bot);
  registerDbLogsCallbacks(bot);

  startDailyDigestScheduler(bot);
  startTwoHourPingScheduler(bot);
  startForexNewsDailyScheduler(bot);
  startVixFearGreedMonitor(bot);
  startXauBiasScheduler(bot);
  scheduleCustomerUpdateBroadcast(bot);
  startBackupJobs(bot);

  bot.catch((err) => {
    const e = err.error as { error_code?: number; description?: string } | Error;
    const desc = "description" in e ? e.description : e instanceof Error ? e.message : String(e);
    const code = "error_code" in e ? e.error_code : 0;

    const ignored = [
      "message is not modified",
      "query is too old",
      "message to edit not found",
      "MESSAGE_ID_INVALID",
      "bot was blocked by the user",
    ];
    if (ignored.some((msg) => desc?.includes(msg))) return;

    logger.error({ err: err.error, update: err.ctx?.update?.update_id, code }, "Bot error");
  });

  return bot;
}

export function getBotInstance(): MyBot {
  if (!botInstance) botInstance = createBot();
  return botInstance;
}

/**
 * Options / volatility desk — strategy toolkit surface.
 * Premium / VIP / owner. Commands: /vol /greeks /spread /iv /setiv
 */
import { InlineKeyboard } from "grammy";
import type { MyBot } from "../index";
import type { BotContext } from "../context";
import { isOwner } from "../helpers";
import { logger } from "../../lib/logger";
import { eq } from "drizzle-orm";
import { db, accessTable } from "@workspace/db";
import {
  runVolAnalysis,
  formatVolCard,
  formatGreeksCard,
  formatSpreadCard,
  formatIvCard,
} from "../services/options-vol/engine";
import { loadVolManual, saveVolManual, parseSetIvArgs } from "../services/options-vol/state";
import { canAccessTrading } from "./trading";

async function canUseVol(ctx: BotContext): Promise<boolean> {
  const uid = ctx.from?.id;
  if (!uid) return false;
  if (isOwner(uid)) return true;
  try {
    const access = await canAccessTrading(uid);
    if (access.ok) return true;
  } catch {
    /* fall through */
  }
  try {
    const [rec] = await db.select().from(accessTable).where(eq(accessTable.userId, uid));
    return !!rec && rec.isApproved && (rec.tier === "premium" || rec.tier === "vip");
  } catch {
    return false;
  }
}

function volKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("📊 /vol", "vol:desk")
    .text("📐 Greeks", "vol:greeks")
    .row()
    .text("📦 Spreads", "vol:spreads")
    .text("📈 IV", "vol:iv")
    .row()
    .text("🥇 Bias", "trading:bias")
    .text("🏠 Menu", "menu:main");
}

async function replyMd(ctx: BotContext, text: string, extra?: { reply_markup?: InlineKeyboard }) {
  await ctx.reply(text, { parse_mode: "Markdown", reply_markup: extra?.reply_markup }).catch(async () => {
    await ctx.reply(text.replace(/[*_`]/g, ""), { reply_markup: extra?.reply_markup });
  });
}

export async function openVolDesk(ctx: BotContext): Promise<void> {
  if (!(await canUseVol(ctx))) {
    await ctx.reply("Options / Vol desk is for Premium / VIP (or owner). Use /plans.");
    return;
  }
  await ctx.reply("Building vol regime + strategy pack…");
  try {
    const snap = await runVolAnalysis({ symbol: "GLD" });
    await replyMd(ctx, formatVolCard(snap), { reply_markup: volKeyboard() });
  } catch (err) {
    logger.error({ err }, "openVolDesk failed");
    await ctx.reply(`Vol desk failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function registerOptionsVolHandlers(bot: MyBot): void {
  bot.command("vol", async (ctx) => {
    await openVolDesk(ctx);
  });

  bot.command("greeks", async (ctx) => {
    if (!(await canUseVol(ctx))) {
      await ctx.reply("Premium / VIP only. /plans");
      return;
    }
    try {
      const snap = await runVolAnalysis({ symbol: "GLD" });
      await replyMd(ctx, formatGreeksCard(snap), { reply_markup: volKeyboard() });
    } catch (err) {
      await ctx.reply(`Greeks failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  bot.command("spread", async (ctx) => {
    if (!(await canUseVol(ctx))) {
      await ctx.reply("Premium / VIP only. /plans");
      return;
    }
    try {
      const snap = await runVolAnalysis({ symbol: "GLD" });
      await replyMd(ctx, formatSpreadCard(snap), { reply_markup: volKeyboard() });
    } catch (err) {
      await ctx.reply(`Spread menu failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  bot.command("iv", async (ctx) => {
    if (!(await canUseVol(ctx))) {
      await ctx.reply("Premium / VIP only. /plans");
      return;
    }
    try {
      const snap = await runVolAnalysis({ symbol: "GLD" });
      await replyMd(ctx, formatIvCard(snap), { reply_markup: volKeyboard() });
    } catch (err) {
      await ctx.reply(`IV failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  bot.command("setiv", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.reply("Owner only.");
      return;
    }
    const text = ctx.message?.text ?? "";
    const parsed = parseSetIvArgs(text);
    if ("error" in parsed) {
      const cur = await loadVolManual();
      await ctx.reply(
        `${parsed.error}\n\nCurrent:\n` +
          `atm=${cur.ivAtm != null ? (cur.ivAtm * 100).toFixed(1) + "%" : "—"}\n` +
          `near=${cur.ivNear != null ? (cur.ivNear * 100).toFixed(1) + "%" : "—"}\n` +
          `far=${cur.ivFar != null ? (cur.ivFar * 100).toFixed(1) + "%" : "—"}\n` +
          `r=${(cur.r * 100).toFixed(2)}% updated=${cur.updatedAt ?? "—"}`,
      );
      return;
    }
    const prev = await loadVolManual();
    const next = {
      ...prev,
      ...parsed,
      updatedAt: new Date().toISOString(),
    };
    if (parsed.note === "cleared") {
      next.ivAtm = null;
      next.ivNear = null;
      next.ivFar = null;
    }
    await saveVolManual(next);
    await ctx.reply(
      `✅ IV saved\n` +
        `atm=${next.ivAtm != null ? (next.ivAtm * 100).toFixed(1) + "%" : "—"}\n` +
        `near=${next.ivNear != null ? (next.ivNear * 100).toFixed(1) + "%" : "—"}\n` +
        `far=${next.ivFar != null ? (next.ivFar * 100).toFixed(1) + "%" : "—"}`,
    );
  });

  bot.callbackQuery("vol:desk", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await openVolDesk(ctx);
  });
  bot.callbackQuery("vol:greeks", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    if (!(await canUseVol(ctx))) return;
    try {
      const snap = await runVolAnalysis({ symbol: "GLD" });
      await replyMd(ctx, formatGreeksCard(snap), { reply_markup: volKeyboard() });
    } catch (err) {
      await ctx.reply(`Greeks failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  bot.callbackQuery("vol:spreads", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    if (!(await canUseVol(ctx))) return;
    try {
      const snap = await runVolAnalysis({ symbol: "GLD" });
      await replyMd(ctx, formatSpreadCard(snap), { reply_markup: volKeyboard() });
    } catch (err) {
      await ctx.reply(`Spreads failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  bot.callbackQuery("vol:iv", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    if (!(await canUseVol(ctx))) return;
    try {
      const snap = await runVolAnalysis({ symbol: "GLD" });
      await replyMd(ctx, formatIvCard(snap), { reply_markup: volKeyboard() });
    } catch (err) {
      await ctx.reply(`IV failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}

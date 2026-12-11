/**
 * Telegram surface for XAUUSD multi-confluence bias engine
 * Alerts only when BUY/SELL + planValid (scalper geometry) + score ≥ 3 + LTF
 */
import type { MyBot } from "../index";
import type { BotContext } from "../context";
import { isOwner } from "../helpers";
import { logger } from "../../lib/logger";
import {
  runXauConfluenceAnalysis,
  formatConfluenceMessage,
  loadGexState,
  saveGexState,
  parseSetGexArgs,
  type ConfluenceResult,
} from "../services/xau-confluence/engine";
import { eq, and, or } from "drizzle-orm";
import { db, accessTable } from "@workspace/db";

let scanTimer: NodeJS.Timeout | null = null;
let lastAlertKey = "";
let lastAlertAt = 0;

function ownerChatId(): number | null {
  const n = Number(process.env.BOT_OWNER_ID ?? process.env.VIX_ALERT_CHAT_ID ?? "0");
  return Number.isFinite(n) && n ? n : null;
}

async function canUseBias(ctx: BotContext): Promise<boolean> {
  const uid = ctx.from?.id;
  if (!uid) return false;
  if (isOwner(uid)) return true;
  try {
    const [rec] = await db.select().from(accessTable).where(eq(accessTable.userId, uid));
    return !!rec && rec.isApproved && (rec.tier === "premium" || rec.tier === "vip");
  } catch {
    return false;
  }
}

async function premiumAndOwnerIds(): Promise<number[]> {
  const ids = new Set<number>();
  const o = ownerChatId();
  if (o) ids.add(o);
  try {
    const rows = await db
      .select({ userId: accessTable.userId })
      .from(accessTable)
      .where(
        and(
          eq(accessTable.isApproved, true),
          or(eq(accessTable.tier, "premium"), eq(accessTable.tier, "vip")),
        ),
      );
    for (const r of rows) ids.add(Number(r.userId));
  } catch {
    /* ignore */
  }
  return [...ids].filter((id) => Number.isFinite(id) && id > 0);
}

function alertDedupeKey(r: ConfluenceResult): string {
  const px = Math.round(r.price / 3) * 3;
  const entry = r.entryLow != null ? Math.round(r.entryLow) : 0;
  return `${r.bias}:${r.score}:${px}:${entry}`;
}

async function broadcast(bot: MyBot, text: string): Promise<void> {
  const ids = await premiumAndOwnerIds();
  for (const id of ids) {
    await bot.api.sendMessage(id, text, { parse_mode: "Markdown" }).catch(async () => {
      await bot.api.sendMessage(id, text.replace(/[*_`]/g, "")).catch(() => {});
    });
  }
}

async function runScheduledScan(bot: MyBot): Promise<void> {
  try {
    const r = await runXauConfluenceAnalysis();
    // Only alert on executable scalp plans
    const high =
      r.planValid &&
      r.score >= 3 &&
      (r.bias === "BUY" || r.bias === "SELL") &&
      r.layers.ltf &&
      r.entryLow != null &&
      r.stop != null &&
      r.tp1 != null;

    if (!high) {
      logger.info(
        { bias: r.bias, score: r.score, planValid: r.planValid },
        "XAU bias scan — no alert",
      );
      return;
    }

    const key = alertDedupeKey(r);
    const now = Date.now();
    if (key === lastAlertKey && now - lastAlertAt < 45 * 60_000) {
      logger.info({ key }, "XAU bias alert suppressed (cooldown)");
      return;
    }
    lastAlertKey = key;
    lastAlertAt = now;
    await broadcast(bot, `🚨 *SCALP SETUP — ${r.bias}*\n\n` + formatConfluenceMessage(r));
    logger.info({ key, score: r.score, bias: r.bias }, "XAU scalp alert sent");
  } catch (err) {
    logger.error({ err }, "XAU bias scheduled scan failed");
  }
}

export function startXauBiasScheduler(bot: MyBot): void {
  if (process.env.XAU_BIAS_DISABLED === "1" || process.env.XAU_BIAS_DISABLED === "true") {
    logger.info("XAU bias scheduler disabled");
    return;
  }
  if (scanTimer) return;
  const everyMs = Math.max(
    5 * 60_000,
    Number(process.env.XAU_BIAS_POLL_MS ?? 15 * 60_000) || 15 * 60_000,
  );
  setTimeout(() => void runScheduledScan(bot), 90_000);
  scanTimer = setInterval(() => void runScheduledScan(bot), everyMs);
  logger.info({ everyMs }, "XAU bias scheduler started");
}

export function registerXauBiasHandlers(bot: MyBot): void {
  bot.command("bias", async (ctx) => {
    if (!(await canUseBias(ctx))) {
      await ctx.reply("XAU bias is for Premium / VIP (or owner). Use /plans.");
      return;
    }
    await ctx.reply("Scanning XAUUSD scalp setup…");
    try {
      const r = await runXauConfluenceAnalysis();
      await ctx.reply(formatConfluenceMessage(r), { parse_mode: "Markdown" }).catch(async () => {
        await ctx.reply(formatConfluenceMessage(r).replace(/[*_`]/g, ""));
      });
    } catch (err) {
      logger.error({ err }, "/bias failed");
      await ctx.reply(`Bias analysis failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  bot.command("setgex", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.reply("Owner only.");
      return;
    }
    const text = ctx.message?.text ?? "";
    const parsed = parseSetGexArgs(text);
    if ("error" in parsed) {
      const cur = await loadGexState();
      await ctx.reply(
        `${parsed.error}\n\nCurrent:\n` +
          `spot=${cur.gldSpot ?? "—"} zg=${cur.zeroGamma ?? "—"} cw=${cur.callWall ?? "—"} pw=${cur.putWall ?? "—"} magnet=${cur.magnet ?? "—"}\n` +
          `source=${cur.source} lock=${cur.manualLock ? "on" : "off"} updated=${cur.updatedAt ?? "—"}`,
      );
      return;
    }
    const prev = await loadGexState();
    const next = {
      ...prev,
      gldSpot: parsed.gldSpot ?? prev.gldSpot,
      zeroGamma: parsed.zeroGamma ?? prev.zeroGamma,
      callWall: parsed.callWall ?? prev.callWall,
      putWall: parsed.putWall ?? prev.putWall,
      magnet: parsed.magnet ?? prev.magnet,
      netGex: prev.netGex,
      source: (parsed.source ?? "manual") as "manual" | "auto" | "none",
      manualLock: parsed.manualLock ?? true,
      updatedAt: new Date().toISOString(),
    };
    await saveGexState(next);
    await ctx.reply(
      `✅ GEX saved\n\n` +
        `spot=${next.gldSpot ?? "—"} zg=${next.zeroGamma ?? "—"}\n` +
        `cw=${next.callWall ?? "—"} pw=${next.putWall ?? "—"} magnet=${next.magnet ?? "—"}\n` +
        `manualLock=${next.manualLock ? "ON" : "OFF"}`,
    );
  });
}

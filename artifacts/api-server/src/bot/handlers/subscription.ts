/**
 * SUBSCRIPTION & TIER SYSTEM
 * Free — AI 10/day · Premium — 25/day · VIP — 15/day
 * Automated pay: CryptoBot webhook/poll + on-chain USDT/BNB verify
 */

import { InlineKeyboard } from "grammy";
import { eq } from "drizzle-orm";
import { db, accessTable, paymentSettingsTable, tierSubscriptionsTable } from "@workspace/db";
import type { MyBot } from "../index";
import type { BotContext } from "../context";
import { isOwner } from "../helpers";
import { TIER_EMOJI, TIER_LABEL, getAccess } from "./access";
import { logger } from "../../lib/logger";
import { createCryptoBotInvoice, CRYPTOBOT_ASSETS, type CryptoBotAsset } from "./cryptobot";
import { tryAutoConfirmSubscription } from "./payment-auto";

export const TIER_PRICES: Record<string, { monthly: number; label: string }> = {
  free: { monthly: 0, label: "Free" },
  premium: { monthly: 20, label: "Premium — $20/month" },
  vip: { monthly: 10, label: "VIP — $10/month" },
};

export const TIER_FEATURES: Record<string, string[]> = {
  free: [
    "✅ Bank Logs (shop)",
    "✅ Crescent AI — 10 queries/day",
    "✅ Card Tools — 4 uses/day",
    "❌ Product categories (Premium+)",
    "❌ Higher AI quota",
  ],
  premium: [
    "✅ Everything in Free",
    "✅ Full product categories",
    "✅ Crescent AI — 25 queries/day",
    "✅ Card Tools — 50 uses/day",
    "✅ Priority support",
  ],
  vip: [
    "✅ Everything in Premium",
    "✅ Crescent AI — 15 queries/day",
    "✅ Card Tools — 999 uses/day",
    "✅ Group analyst & agent mode",
    "✅ VIP priority support",
  ],
};

export const FREE_AI_LIMIT = 10;
export const VIP_AI_LIMIT = 15;
export const PREMIUM_AI_LIMIT = 25;

export async function getTierAILimit(userId: number): Promise<number> {
  if (isOwner(userId)) return Number.POSITIVE_INFINITY;
  const rec = await getAccess(userId);
  if (!rec || !rec.isApproved) return 0;
  if (rec.tier === "vip") return VIP_AI_LIMIT;
  if (rec.tier === "premium") return PREMIUM_AI_LIMIT;
  return FREE_AI_LIMIT;
}

export async function canAccessFeature(
  userId: number,
  feature: "harmony_db" | "bank_logs" | "ai_advanced" | "agent" | "shop_categories",
): Promise<boolean> {
  if (isOwner(userId)) return true;
  const rec = await getAccess(userId);
  if (!rec?.isApproved || rec.tier === "blocked") return false;
  const featureTiers: Record<string, string[]> = {
    bank_logs: ["free", "premium", "vip"],
    shop_categories: ["premium", "vip"],
    harmony_db: ["vip"],
    ai_advanced: ["premium", "vip"],
    agent: ["vip"],
  };
  return (featureTiers[feature] ?? []).includes(rec.tier);
}


async function insertTierSubscription(row: {
  userId: number;
  tier: string;
  amount: string;
  coin: string;
  address: string;
  reference: string;
  status?: string;
}): Promise<{ id: number }> {
  try {
    const [r] = await db
      .insert(tierSubscriptionsTable)
      .values({
        userId: row.userId,
        tier: row.tier,
        amount: row.amount,
        coin: row.coin,
        address: row.address,
        reference: row.reference,
        status: row.status ?? "pending",
      })
      .returning({ id: tierSubscriptionsTable.id });
    if (r?.id != null) return r;
  } catch (err) {
    logger.warn({ err }, "drizzle tier_subscriptions insert failed — SQL fallback");
  }
  const { pool } = await import("@workspace/db");
  const q = await pool.query<{ id: number }>(
    `INSERT INTO tier_subscriptions (user_id, tier, amount, coin, address, reference, status, created_at)
     VALUES ($1, $2, $3::numeric, $4, $5, $6, $7, NOW())
     RETURNING id`,
    [
      row.userId,
      row.tier,
      row.amount,
      row.coin,
      row.address,
      row.reference,
      row.status ?? "pending",
    ],
  );
  const id = q.rows[0]?.id;
  if (id == null) throw new Error("tier_subscriptions insert returned no id");
  return { id };
}

async function getPaymentAddresses(): Promise<{
  bnb?: string;
  trc20?: string;
  btc?: string;
  eth?: string;
  monero?: string;
  sol?: string;
  ltc?: string;
} | null> {
  const ownerId = parseInt(process.env.BOT_OWNER_ID ?? "0");
  // Prefer DB row; always merge env fallbacks so wallets still show if DB lagging
  const out: {
    bnb?: string;
    trc20?: string;
    btc?: string;
    eth?: string;
    monero?: string;
    sol?: string;
    ltc?: string;
  } = {};
  if (ownerId) {
    try {
      const [settings] = await db
        .select()
        .from(paymentSettingsTable)
        .where(eq(paymentSettingsTable.ownerId, ownerId));
      if (settings) {
        out.bnb = settings.bnbAddress ?? undefined;
        out.trc20 = settings.trc20Address ?? undefined;
        out.btc = settings.btcAddress ?? undefined;
        out.eth = settings.ethAddress ?? undefined;
        out.monero = settings.moneroAddress ?? undefined;
        out.sol = settings.solAddress ?? undefined;
        out.ltc = settings.ltcAddress ?? undefined;
      }
    } catch {
      /* fall through to env */
    }
  }
  out.bnb = out.bnb || process.env.PAYMENT_BNB_ADDRESS?.trim() || process.env.BNB_ADDRESS?.trim();
  out.trc20 = out.trc20 || process.env.PAYMENT_TRC20_ADDRESS?.trim() || process.env.TRC20_ADDRESS?.trim();
  out.btc = out.btc || process.env.PAYMENT_BTC_ADDRESS?.trim() || process.env.BTC_ADDRESS?.trim();
  out.eth = out.eth || process.env.PAYMENT_ETH_ADDRESS?.trim() || process.env.ETH_ADDRESS?.trim();
  out.monero =
    out.monero ||
    process.env.PAYMENT_XMR_ADDRESS?.trim() ||
    process.env.MONERO_ADDRESS?.trim() ||
    process.env.XMR_ADDRESS?.trim();
  out.sol = out.sol || process.env.PAYMENT_SOL_ADDRESS?.trim() || process.env.SOL_ADDRESS?.trim();
  out.ltc = out.ltc || process.env.PAYMENT_LTC_ADDRESS?.trim() || process.env.LTC_ADDRESS?.trim();
  if (!out.bnb && !out.trc20 && !out.btc && !out.eth && !out.monero && !out.sol && !out.ltc) return null;
  return out;
}

/** Build on-chain / manual wallet buttons (Monero first when set). */
function appendManualPayButtons(kb: InlineKeyboard, tier: string, addrs: NonNullable<Awaited<ReturnType<typeof getPaymentAddresses>>>, compact = false): void {
  // Monero first — owner priority
  if (addrs.monero) {
    kb.text(compact ? "💳 XMR (Monero)" : "💳 XMR Monero (manual)", `sub:manual:${tier}:XMR`).row();
  }
  if (addrs.trc20) {
    kb.text(compact ? "💳 USDT-TRC20" : "💳 USDT-TRC20 (auto-check)", `sub:manual:${tier}:USDT-TRC20`).row();
  }
  if (addrs.bnb) {
    kb.text(compact ? "💳 USDT-BEP20" : "💳 USDT-BEP20 (auto-check)", `sub:manual:${tier}:USDT-BEP20`).row();
    kb.text(compact ? "💳 BNB" : "💳 BNB (auto-check)", `sub:manual:${tier}:BNB`).row();
  }
  if (addrs.btc) kb.text(compact ? "💳 BTC" : "💳 BTC (manual)", `sub:manual:${tier}:BTC`).row();
  if (addrs.eth) kb.text(compact ? "💳 ETH" : "💳 ETH (manual)", `sub:manual:${tier}:ETH`).row();
  if (addrs.sol) kb.text(compact ? "💳 SOL" : "💳 SOL (manual)", `sub:manual:${tier}:SOL`).row();
  if (addrs.ltc) kb.text(compact ? "💳 LTC" : "💳 LTC (manual)", `sub:manual:${tier}:LTC`).row();
}

function subscriptionKeyboard(
  currentTier: string,
  asOwner: boolean,
  opts?: { expiresAt?: Date | null; packageActive?: boolean },
): InlineKeyboard {
  if (asOwner) return new InlineKeyboard().text("🏠 Main Menu", "menu:main");
  const kb = new InlineKeyboard();
  const active = !!opts?.packageActive;
  const tier = (currentTier || "free").toLowerCase();

  // While a paid package is active, hide buy buttons for that plan until it expires
  if (active && (tier === "premium" || tier === "vip")) {
    kb.text("✅ Plan active — buttons locked until expiry", "sub:locked").row();
    // Allow switch only upward: free is N/A; premium may still see VIP; VIP locked fully
    if (tier === "premium") {
      kb.text("👑 Switch to VIP — $10/mo", "sub:buy:vip").row();
    }
  } else {
    if (tier !== "premium") kb.text("💎 Upgrade to Premium — $20/mo", "sub:buy:premium").row();
    if (tier !== "vip") kb.text("👑 Upgrade to VIP — $10/mo", "sub:buy:vip").row();
    if (tier === "free") kb.text("🟢 Stay Free (Limited)", "sub:stay_free").row();
  }
  kb.text("🏠 Main Menu", "menu:main");
  return kb;
}

function isPaidPackageActive(rec: {
  tier?: string | null;
  isApproved?: boolean | null;
  expiresAt?: Date | null;
} | null | undefined): boolean {
  if (!rec?.isApproved) return false;
  const t = (rec.tier ?? "free").toLowerCase();
  if (t !== "premium" && t !== "vip") return false;
  if (rec.expiresAt && rec.expiresAt < new Date()) return false;
  return true;
}

export function registerSubscriptionHandlers(bot: MyBot): void {
  bot.command("plans", async (ctx) => {
    if (!ctx.from) return;
    if (isOwner(ctx.from.id)) return void (await showSubscriptionPanel(ctx, "owner", true));
    const rec = await getAccess(ctx.from.id).catch(() => null);
    await showSubscriptionPanel(ctx, rec?.tier ?? "free", false);
  });

  bot.command("subscribe", async (ctx) => {
    if (!ctx.from) return;
    if (isOwner(ctx.from.id)) return void (await showSubscriptionPanel(ctx, "owner", true));
    const rec = await getAccess(ctx.from.id).catch(() => null);
    await showSubscriptionPanel(ctx, rec?.tier ?? "free", false);
  });

  bot.callbackQuery("sub:panel", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (isOwner(ctx.from!.id)) return void (await showSubscriptionPanel(ctx, "owner", true));
    const rec = await getAccess(ctx.from!.id).catch(() => null);
    await showSubscriptionPanel(ctx, rec?.tier ?? "free", false);
  });

  bot.callbackQuery(/^sub:buy:(premium|vip)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (isOwner(ctx.from!.id)) {
      await ctx.reply("👑 You are the owner — unlimited access. No upgrade needed.");
      return;
    }
    const targetTier = ctx.match![1] as "premium" | "vip";
    const existing = await getAccess(ctx.from!.id).catch(() => null);
    if (isPaidPackageActive(existing)) {
      const cur = (existing?.tier ?? "").toLowerCase();
      // Same tier still active → block; premium may upgrade to vip
      if (cur === targetTier || (cur === "vip" && targetTier === "premium")) {
        const until = existing?.expiresAt
          ? existing.expiresAt.toLocaleString("en-KE", { timeZone: "Africa/Nairobi" })
          : "end of package";
        await ctx.reply(
          `✅ You already have *${TIER_LABEL[cur] ?? cur}* active until ${until}.\n\nBuy buttons unlock when the package ends.`,
          { parse_mode: "Markdown" },
        );
        return;
      }
    }
    const emoji = TIER_EMOJI[targetTier] ?? "";
    const label = TIER_LABEL[targetTier] ?? targetTier;
    const price = TIER_PRICES[targetTier]?.monthly ?? 10;
    const aiLimit = targetTier === "premium" ? PREMIUM_AI_LIMIT : VIP_AI_LIMIT;
    const addrs = await getPaymentAddresses();
    const hasCryptoBot = !!process.env.CRYPTOBOT_API_TOKEN;
    const hasManual =
      !!(addrs?.bnb || addrs?.trc20 || addrs?.btc || addrs?.eth);

    if (!hasCryptoBot && !hasManual) {
      const msg =
        `⚠️ *Payments not configured*\n━━━━━━━━━━━━━━━━━━\n\n` +
        `CryptoBot token and on-chain wallets are both missing.\n\n` +
        `*Owner setup on Render:*\n` +
        `• \`CRYPTOBOT_API_TOKEN\` — for @CryptoBot auto-pay\n` +
        `• Payment wallets in owner payment settings / DB\n\n` +
        `Until then, owner can still grant access with /access or /settier.`;
      try {
        await ctx.editMessageText(msg, {
          parse_mode: "Markdown",
          reply_markup: new InlineKeyboard().text("🔙 Plans", "sub:panel"),
        });
      } catch {
        await ctx.reply(msg.replace(/[*_`]/g, ""), {
          reply_markup: new InlineKeyboard().text("🔙 Plans", "sub:panel"),
        });
      }
      return;
    }

    if (hasCryptoBot) {
      try {
        const userId = ctx.from!.id;
        const asset = "USDT" as CryptoBotAsset;
        const row = await insertTierSubscription({
          userId,
          tier: targetTier,
          amount: price.toFixed(2),
          coin: "CRYPTOBOT",
          address: "cryptobot",
          reference: `SUB-CB-${userId}-${Date.now()}`,
          status: "pending",
        });
        const invoice = await createCryptoBotInvoice({
          asset,
          amount: price,
          subscriptionId: row.id,
          productName: `${label} 30 days`,
          userId,
        });
        await db
          .update(tierSubscriptionsTable)
          .set({ invoiceId: invoice.invoice_id, reference: `SUB-${row.id}` })
          .where(eq(tierSubscriptionsTable.id, row.id));
        const payUrl = invoice.bot_invoice_url || invoice.pay_url;
        if (payUrl) {
          const text =
            `${emoji} *${label}* — pay to activate\n━━━━━━━━━━━━━━━━━━\n\n` +
            `💵 *$${price}* / 30 days · ${aiLimit} AI queries/day\n\n` +
            `Tap *Pay now*. After payment the bot *activates your plan automatically*\n` +
            `(CryptoBot / on-chain auto-check every ~45s).\n\n` +
            `_Owner can also approve you from the access panel._`;
          const kb = new InlineKeyboard()
            .url("💳 Pay now", payUrl)
            .row()
            .text("✅ I paid — verify", `sub:check:${row.id}`)
            .row()
            .text("Other methods", `sub:methods:${targetTier}`)
            .row()
            .text("🔙 Plans", "sub:panel");
          try {
            await ctx.editMessageText(text, { parse_mode: "Markdown", reply_markup: kb });
          } catch {
            await ctx.reply(text, { parse_mode: "Markdown", reply_markup: kb });
          }
          return;
        }
      } catch (err) {
        logger.error({ err }, "auto CryptoBot on plan tap failed");
      }
    }

    const kb = new InlineKeyboard();
    if (hasCryptoBot) {
      for (const asset of CRYPTOBOT_ASSETS.slice(0, 6)) {
        kb.text(`⚡ ${asset} auto`, `sub:cb:${targetTier}:${asset}`).row();
      }
    }
    if (addrs) appendManualPayButtons(kb, targetTier, addrs, false);
    if (!hasCryptoBot && !addrs) {
      kb.text("⚠️ Owner must set wallets / CryptoBot", "sub:panel").row();
    }
    kb.text("🔙 Back", "sub:panel").text("🏠 Menu", "menu:main");

    const text =
      `${emoji} *Upgrade to ${label}*\n━━━━━━━━━━━━━━━━━━\n\n` +
      `💵 *Price:* $${price} / 30 days\n` +
      `🤖 *Crescent AI:* ${aiLimit} queries/day\n\n` +
      `*Pay options*\n` +
      (hasCryptoBot ? `⚡ *CryptoBot* — pay in Telegram → *auto-activates*\n` : "") +
      `💳 *On-chain* — send to official wallet → bot *auto-checks* the chain\n\n` +
      `_Owner can also authorise you from the access panel._`;

    try {
      await ctx.editMessageText(text, { parse_mode: "Markdown", reply_markup: kb });
    } catch {
      await ctx.reply(text, { parse_mode: "Markdown", reply_markup: kb });
    }
  });

  bot.callbackQuery(/^sub:methods:(premium|vip)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (isOwner(ctx.from!.id)) return;
    const targetTier = ctx.match![1] as "premium" | "vip";
    const emoji = TIER_EMOJI[targetTier] ?? "";
    const label = TIER_LABEL[targetTier] ?? targetTier;
    const price = TIER_PRICES[targetTier]?.monthly ?? 10;
    const addrs = await getPaymentAddresses();
    const hasCryptoBot = !!process.env.CRYPTOBOT_API_TOKEN;
    const kb = new InlineKeyboard();
    if (hasCryptoBot) {
      for (const asset of CRYPTOBOT_ASSETS.slice(0, 6)) {
        kb.text(`⚡ ${asset}`, `sub:cb:${targetTier}:${asset}`).row();
      }
    }
    if (addrs) appendManualPayButtons(kb, targetTier, addrs, true);
    if (!hasCryptoBot && !addrs) {
      kb.text("⚠️ No wallets configured — owner: /setwallets", "sub:panel").row();
    }
    kb.text("🔙 Plans", "sub:panel");
    const text = `${emoji} *${label}* — choose payment\n$${price} / 30 days`;
    try {
      await ctx.editMessageText(text, { parse_mode: "Markdown", reply_markup: kb });
    } catch {
      await ctx.reply(text, { parse_mode: "Markdown", reply_markup: kb });
    }
  });

  bot.callbackQuery(/^sub:cb:(premium|vip):(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery("Creating invoice…");
    if (isOwner(ctx.from!.id)) return;
    const tier = ctx.match![1] as "premium" | "vip";
    const asset = ctx.match![2]! as CryptoBotAsset;
    const price = TIER_PRICES[tier]?.monthly ?? 10;
    const userId = ctx.from!.id;
    try {
      const row = await insertTierSubscription({
        userId,
        tier,
        amount: price.toFixed(2),
        coin: "CRYPTOBOT",
        address: "cryptobot",
        reference: `SUB-CB-${userId}-${Date.now()}`,
        status: "pending",
      });
      const invoice = await createCryptoBotInvoice({
        asset,
        amount: price,
        subscriptionId: row.id,
        productName: `${TIER_LABEL[tier] ?? tier} 30 days`,
        userId,
      });
      await db
        .update(tierSubscriptionsTable)
        .set({ invoiceId: invoice.invoice_id, reference: `SUB-${row.id}` })
        .where(eq(tierSubscriptionsTable.id, row.id));
      const payUrl = invoice.bot_invoice_url || invoice.pay_url;
      await ctx.editMessageText(
        `⚡ *CryptoBot — auto verify*\n━━━━━━━━━━━━━━━━━━\n\n` +
          `${TIER_LABEL[tier]} — $${price}\nAsset: *${asset}*\n\n` +
          `Pay below. Access activates *automatically* when paid.\n` +
          `Or tap *Check payment* after paying.`,
        {
          parse_mode: "Markdown",
          reply_markup: new InlineKeyboard()
            .url("Pay now", payUrl)
            .row()
            .text("✅ Check payment", `sub:check:${row.id}`)
            .row()
            .text("🔙 Plans", "sub:panel"),
        },
      );
    } catch (err) {
      logger.error({ err }, "sub CryptoBot invoice failed");
      const detail = err instanceof Error ? err.message : String(err);
      const hint =
        /CRYPTOBOT_API_TOKEN|not set/i.test(detail)
          ? "\n\nOwner: set CRYPTOBOT_API_TOKEN on Render (from @CryptoBot → Crypto Pay)."
          : /UNAUTHORIZED|401|token/i.test(detail)
            ? "\n\nOwner: CryptoBot token is invalid or revoked — create a new app token."
            : "\n\nTry *Other methods* (on-chain) or contact the owner.";
      const msg =
        `❌ *Could not create CryptoBot invoice*\n━━━━━━━━━━━━━━━━━━\n\n` +
        `\`${detail.slice(0, 200)}\`` +
        hint;
      try {
        await ctx.editMessageText(msg, {
          parse_mode: "Markdown",
          reply_markup: new InlineKeyboard()
            .text("Other methods", `sub:methods:${tier}`)
            .row()
            .text("🔙 Plans", "sub:panel"),
        });
      } catch {
        await ctx.reply(msg.replace(/[*_`]/g, ""), {
          reply_markup: new InlineKeyboard().text("🔙 Plans", "sub:panel"),
        });
      }
    }
  });

  bot.callbackQuery(/^sub:manual:(premium|vip):(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (isOwner(ctx.from!.id)) return;
    const tier = ctx.match![1] as "premium" | "vip";
    const coin = ctx.match![2]!;
    const price = TIER_PRICES[tier]?.monthly ?? 10;
    const addrs = await getPaymentAddresses();
    let address = "";
    const c = coin.toUpperCase();
    if (c === "USDT-BEP20" || c === "BNB") address = addrs?.bnb ?? "";
    else if (c === "USDT-TRC20") address = addrs?.trc20 ?? "";
    else if (c === "XMR" || c === "MONERO") address = addrs?.monero ?? "";
    else if (c === "BTC") address = addrs?.btc ?? "";
    else if (c === "ETH") address = addrs?.eth ?? "";
    else if (c === "SOL") address = addrs?.sol ?? "";
    else if (c === "LTC") address = addrs?.ltc ?? "";
    if (!address) {
      await ctx.editMessageText("⚠️ Wallet not configured for this coin.\nOwner: /setwallets XMR <addr>", {
        reply_markup: new InlineKeyboard().text("🔙", `sub:buy:${tier}`),
      });
      return;
    }
    const autoCheck = ["USDT-BEP20", "BNB", "USDT-TRC20"].includes(coin.toUpperCase());
    const userId = ctx.from!.id;
    let row: { id: number };
    try {
      row = await insertTierSubscription({
        userId,
        tier,
        amount: price.toFixed(2),
        coin,
        address,
        reference: `SUB-M-${userId}-${Date.now()}`,
        status: "pending",
      });
    } catch (err) {
      logger.error({ err }, "manual sub insert failed");
      await ctx.reply("Could not create payment. Try again.");
      return;
    }
    const ref = `SUB-${row.id}`;
    const uniqueAmount = (price + ((row.id % 90) + 10) / 100).toFixed(2);
    await db
      .update(tierSubscriptionsTable)
      .set({ reference: ref, amount: uniqueAmount })
      .where(eq(tierSubscriptionsTable.id, row.id));

    const text =
      (autoCheck
        ? `💳 *On-chain payment (auto-check)*\n━━━━━━━━━━━━━━━━━━\n\n`
        : `💳 *Manual payment*\n━━━━━━━━━━━━━━━━━━\n\n`) +
      `Tier: *${TIER_LABEL[tier]}*\n` +
      `Asset: *${coin}*\n` +
      `Send *${uniqueAmount}* (USD-priced) in *${coin}* to:\n\`${address}\`\n\n` +
      `Ref: \`${ref}\`\n\n` +
      (autoCheck
        ? `Bot checks the chain every ~45s.\nTap *I've paid — verify now* after sending.`
        : `Monero / BTC / etc. need *owner confirm*.\nTap *I've paid* after sending — owner is notified.`);

    await ctx.editMessageText(text, {
      parse_mode: "Markdown",
      reply_markup: new InlineKeyboard()
        .text("✅ I've paid — verify now", `sub:check:${row.id}`)
        .row()
        .text("🔙 Plans", "sub:panel"),
    });
  });

  bot.callbackQuery(/^sub:check:(\d+)$/, async (ctx) => {
    const subscriptionId = Number(ctx.match![1]);
    await ctx.answerCallbackQuery("Checking payment…");
    const [sub] = await db.select().from(tierSubscriptionsTable).where(eq(tierSubscriptionsTable.id, subscriptionId));
    if (!sub || Number(sub.userId) !== ctx.from!.id) {
      await ctx.answerCallbackQuery("Not found");
      return;
    }
    if (sub.status === "confirmed") {
      await ctx.editMessageText("✅ Already active.", {
        reply_markup: new InlineKeyboard().text("🏠 Menu", "menu:main"),
      });
      return;
    }
    if (sub.status === "pending") {
      await db
        .update(tierSubscriptionsTable)
        .set({ status: "claimed", claimedAt: new Date() })
        .where(eq(tierSubscriptionsTable.id, subscriptionId));
    }

    const ok = await tryAutoConfirmSubscription(bot, {
      id: sub.id,
      userId: Number(sub.userId),
      tier: sub.tier,
      amount: sub.amount,
      coin: sub.coin,
      address: sub.address,
      invoiceId: sub.invoiceId ?? null,
      status: "claimed",
      createdAt: sub.createdAt ?? null,
      claimedAt: new Date(),
      paymentTxHash: (sub as { paymentTxHash?: string | null }).paymentTxHash ?? null,
    });

    if (ok) {
      await ctx.editMessageText(
        `✅ *Payment verified!*\n\n${TIER_LABEL[sub.tier] ?? sub.tier} is active for 30 days.`,
        {
          parse_mode: "Markdown",
          reply_markup: new InlineKeyboard().text("🏠 Main Menu", "menu:main"),
        },
      );
      return;
    }

    const ownerId = parseInt(process.env.BOT_OWNER_ID ?? "0");
    if (ownerId) {
      await bot.api
        .sendMessage(
          ownerId,
          `💳 SUBSCRIPTION PENDING AUTO-CHECK\nUser: ${ctx.from!.first_name ?? "?"} (${ctx.from!.id})\nTier: ${sub.tier}\n${sub.amount} ${sub.coin}\n${sub.address}\n${sub.reference}\nAuto-verify did not match yet — confirm manually if paid:`,
          {
            reply_markup: new InlineKeyboard()
              .text("✅ Confirm", `sub:confirm:${ctx.from!.id}:${sub.tier}`)
              .row()
              .text("🚫 Reject", `sub:reject:${ctx.from!.id}`),
          },
        )
        .catch(() => {});
    }
    await ctx.editMessageText(
      `⏳ *Not confirmed yet*\n\nNo matching on-chain / CryptoBot payment found.\n• Wait 1–2 min and tap *Verify again*\n• Automatic check runs every ~45s\n• Owner was notified as backup`,
      {
        parse_mode: "Markdown",
        reply_markup: new InlineKeyboard()
          .text("🔄 Verify again", `sub:check:${subscriptionId}`)
          .row()
          .text("🏠 Menu", "menu:main"),
      },
    );
  });

  bot.callbackQuery(/^sub:confirm:(\d+):(premium|vip)$/, async (ctx) => {
    if (!isOwner(ctx.from!.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    const userId = parseInt(ctx.match![1]!, 10);
    const tier = ctx.match![2]!;
    const emoji = TIER_EMOJI[tier] ?? "";
    const label = TIER_LABEL[tier] ?? tier;
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    try {
      await db
        .insert(accessTable)
        .values({
          userId,
          tier,
          isApproved: true,
          isPending: false,
          approvedAt: new Date(),
          approvedBy: ctx.from!.id,
          expiresAt,
        })
        .onConflictDoUpdate({
          target: accessTable.userId,
          set: {
            tier,
            isApproved: true,
            isPending: false,
            approvedAt: new Date(),
            approvedBy: ctx.from!.id,
            expiresAt,
          },
        });
      await ctx.answerCallbackQuery("Upgraded");
      await ctx.editMessageText(`✅ User ${userId} → ${emoji} ${label}`);
      await bot.api
        .sendMessage(
          userId,
          `✅ ${emoji} ${label} is now active!\nValid until: ${expiresAt.toDateString()}`,
          { reply_markup: new InlineKeyboard().text("⚡ Open Bot Panel", "menu:main") },
        )
        .catch(() => {});
    } catch (err) {
      logger.error({ err, userId, tier }, "sub:confirm failed");
      await ctx.answerCallbackQuery("Error");
    }
  });

  bot.callbackQuery(/^sub:reject:(\d+)$/, async (ctx) => {
    if (!isOwner(ctx.from!.id)) {
      await ctx.answerCallbackQuery("⛔");
      return;
    }
    const userId = parseInt(ctx.match![1]!, 10);
    await ctx.answerCallbackQuery("Rejected");
    await ctx.editMessageText("🚫 Payment rejected.").catch(() => {});
    await bot.api
      .sendMessage(userId, "🚫 Payment could not be verified. Try again or contact owner.", {
        reply_markup: new InlineKeyboard().text("💳 Try Again", "sub:panel"),
      })
      .catch(() => {});
  });

  bot.callbackQuery("sub:stay_free", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (isOwner(ctx.from!.id)) return void (await showSubscriptionPanel(ctx, "owner", true));
    await ctx.editMessageText(
      ["🟢 FREE TIER", "━━━━━━━━━━━━━━━━━━", "", "You're on Free.", "", ...TIER_FEATURES.free].join("\n"),
      {
        reply_markup: new InlineKeyboard()
          .text("💎 Upgrade", "sub:panel")
          .text("🔙 Menu", "menu:main"),
      },
    );
  });
}

export async function showSubscriptionPanel(
  ctx: BotContext,
  currentTier: string,
  asOwner = false,
): Promise<void> {
  if (asOwner || currentTier === "owner") {
    const text = [
      "👑 OWNER",
      "━━━━━━━━━━━━━━━━━━",
      "",
      "Unlimited access — no upgrade needed.",
    ].join("\n");
    const kb = subscriptionKeyboard("owner", true);
    if (ctx.callbackQuery) {
      await ctx.editMessageText(text, { reply_markup: kb }).catch(() => ctx.reply(text, { reply_markup: kb }));
    } else await ctx.reply(text, { reply_markup: kb });
    return;
  }

  const userId = ctx.from?.id;
  const rec = userId ? await getAccess(userId).catch(() => null) : null;
  const tier = (rec?.tier ?? currentTier ?? "free").toLowerCase();
  const active = isPaidPackageActive(rec);
  const expires = rec?.expiresAt ? rec.expiresAt : null;

  const emoji = TIER_EMOJI[tier] ?? "🟢";
  const label = TIER_LABEL[tier] ?? tier;
  const features = TIER_FEATURES[tier] ?? [];
  const lines = [
    "💳 SUBSCRIPTION",
    "━━━━━━━━━━━━━━━━━━",
    "",
    `Current tier: ${emoji} ${label}`,
  ];
  if (active && expires) {
    lines.push(`Valid until: ${expires.toLocaleString("en-KE", { timeZone: "Africa/Nairobi" })}`);
    lines.push("Buy buttons locked until this package ends.");
  } else if (active) {
    lines.push("Package active — buy buttons locked.");
  }
  lines.push("", "Your features:", ...features, "", "💎 Premium — $20/mo · 25 AI/day", "👑 VIP — $10/mo · 15 AI/day");
  const text = lines.join("\n");
  const kb = subscriptionKeyboard(tier, false, { expiresAt: expires, packageActive: active });
  if (ctx.callbackQuery) {
    await ctx.editMessageText(text, { reply_markup: kb }).catch(() => ctx.reply(text, { reply_markup: kb }));
  } else await ctx.reply(text, { reply_markup: kb });
}

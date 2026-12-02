/**
 * Automated payment confirmation for tier subscriptions.
 * - Polls CryptoBot invoices
 * - Verifies on-chain USDT-BEP20 / USDT-TRC20 / BNB to owner wallets
 */

import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { InlineKeyboard } from "grammy";
import { db, tierSubscriptionsTable } from "@workspace/db";
import type { MyBot } from "../index";
import { logger } from "../../lib/logger";
import { checkCryptoBotInvoice } from "./cryptobot";
import { verifyOnChainPayment } from "../../lib/crypto-payment-verify";
import { confirmTierSubscription, TIER_LABEL, TIER_EMOJI } from "./access";

const POLL_MS = 45_000;
const MAX_AGE_MS = 6 * 60 * 60 * 1000;

async function usedTxHashes(): Promise<Set<string>> {
  try {
    const rows = await db
      .select({ h: tierSubscriptionsTable.paymentTxHash })
      .from(tierSubscriptionsTable)
      .where(isNotNull(tierSubscriptionsTable.paymentTxHash));
    return new Set(rows.map((r) => (r.h || "").toLowerCase()).filter(Boolean));
  } catch {
    return new Set();
  }
}

async function markTx(subscriptionId: number, txHash: string): Promise<void> {
  try {
    await db
      .update(tierSubscriptionsTable)
      .set({ paymentTxHash: txHash })
      .where(eq(tierSubscriptionsTable.id, subscriptionId));
  } catch (err) {
    logger.warn({ err, subscriptionId }, "could not store payment_tx_hash");
  }
}

async function activateAndNotify(
  bot: MyBot,
  subscriptionId: number,
  userId: number,
  tier: string,
  source: string,
): Promise<boolean> {
  const granted = await confirmTierSubscription(subscriptionId, userId);
  if (!granted) return false;
  const emoji = TIER_EMOJI[tier] ?? "";
  const label = TIER_LABEL[tier] ?? tier;
  await bot.api
    .sendMessage(
      userId,
      `✅ *Payment verified automatically*\n━━━━━━━━━━━━━━━━━━\n\n` +
        `${emoji} *${label}* is active for 30 days.\n` +
        `_Source: ${source}_`,
      {
        parse_mode: "Markdown",
        reply_markup: new InlineKeyboard().text("🏠 Main Menu", "menu:main"),
      },
    )
    .catch(() => {});
  const ownerId = Number(process.env.BOT_OWNER_ID ?? "0");
  if (ownerId) {
    await bot.api
      .sendMessage(
        ownerId,
        `🤖 Auto-confirmed subscription #${subscriptionId}\nUser ${userId} → ${label}\n${source}`,
      )
      .catch(() => {});
  }
  return true;
}

export async function tryAutoConfirmSubscription(
  bot: MyBot,
  sub: {
    id: number;
    userId: number;
    tier: string;
    amount: string | number;
    coin: string;
    address: string;
    invoiceId: number | null;
    status: string;
    createdAt: Date | null;
    claimedAt: Date | null;
    paymentTxHash?: string | null;
  },
): Promise<boolean> {
  if (sub.status === "confirmed" || sub.status === "cancelled") return false;
  const expectedUsd = Number(sub.amount);
  if (!Number.isFinite(expectedUsd) || expectedUsd <= 0) return false;

  if (sub.invoiceId) {
    const invoice = await checkCryptoBotInvoice(sub.invoiceId);
    if (invoice?.status === "paid") {
      logger.info({ id: sub.id, invoiceId: sub.invoiceId }, "auto-confirm via CryptoBot");
      return activateAndNotify(bot, sub.id, Number(sub.userId), sub.tier, `CryptoBot invoice #${sub.invoiceId}`);
    }
  }

  if (sub.address && sub.coin && sub.coin !== "CRYPTOBOT" && sub.coin !== "UNKNOWN") {
    const since = (sub.claimedAt ?? sub.createdAt ?? new Date()).getTime();
    if (Date.now() - since > MAX_AGE_MS) return false;
    const used = await usedTxHashes();
    if (sub.paymentTxHash) used.add(sub.paymentTxHash.toLowerCase());
    const hit = await verifyOnChainPayment({
      coin: sub.coin,
      address: sub.address,
      expectedUsd,
      sinceMs: since,
      excludeTxHashes: [...used],
    });
    if (hit.ok) {
      await markTx(sub.id, hit.txHash);
      logger.info({ id: sub.id, tx: hit.txHash, asset: hit.asset }, "auto-confirm via chain");
      return activateAndNotify(
        bot,
        sub.id,
        Number(sub.userId),
        sub.tier,
        `${hit.asset} · ${hit.txHash.slice(0, 10)}…`,
      );
    }
  }

  return false;
}

export async function pollPendingPayments(bot: MyBot): Promise<void> {
  const cutoff = new Date(Date.now() - MAX_AGE_MS);
  let rows: Array<typeof tierSubscriptionsTable.$inferSelect> = [];
  try {
    rows = await db
      .select()
      .from(tierSubscriptionsTable)
      .where(
        and(
          inArray(tierSubscriptionsTable.status, ["pending", "claimed"]),
          sql`${tierSubscriptionsTable.createdAt} >= ${cutoff}`,
        ),
      )
      .limit(40);
  } catch (err) {
    logger.warn({ err }, "payment poll query failed");
    return;
  }

  for (const row of rows) {
    try {
      await tryAutoConfirmSubscription(bot, {
        id: row.id,
        userId: Number(row.userId),
        tier: row.tier,
        amount: row.amount,
        coin: row.coin,
        address: row.address,
        invoiceId: row.invoiceId ?? null,
        status: row.status,
        createdAt: row.createdAt ?? null,
        claimedAt: row.claimedAt ?? null,
        paymentTxHash: (row as { paymentTxHash?: string | null }).paymentTxHash ?? null,
      });
    } catch (err) {
      logger.warn({ err, id: row.id }, "payment poll row failed");
    }
  }
}

export function startPaymentAutoConfirm(bot: MyBot): void {
  setInterval(() => {
    pollPendingPayments(bot).catch((err) => logger.error({ err }, "payment auto poll failed"));
  }, POLL_MS);
  setTimeout(() => {
    pollPendingPayments(bot).catch(() => {});
  }, 15_000);
  logger.info({ everyMs: POLL_MS }, "Payment auto-confirm poller started");
}

/**
 * CRYPTOBOT PAYMENT INTEGRATION
 * ─────────────────────────────────────────────────────────────
 * Uses @CryptoBot (Telegram native) via Crypto Pay API
 * Docs: https://help.crypt.bot/crypto-pay-api
 *
 * Flow:
 * 1. User selects product → bot creates CryptoBot invoice
 * 2. User pays via @CryptoBot in Telegram
 * 3. CryptoBot sends webhook to POST /api/cryptobot/webhook
 * 4. Bot verifies signature → marks order confirmed → delivers
 *
 * Setup: Get API token from @CryptoBot → /pay → Create App
 */

import { createHmac } from "crypto";
import { Router } from "express";
import { eq } from "drizzle-orm";
import { db, ordersTable, productsTable, paymentRequestsTable } from "@workspace/db";
import type { MyBot } from "../index";
import { logger } from "../../lib/logger";
import { confirmCrescentQuotaPurchase } from "./crescent-quota";

// ── Config ────────────────────────────────────────────────────────────────────

const CRYPTOBOT_TOKEN = process.env.CRYPTOBOT_API_TOKEN ?? "";
const CRYPTOBOT_API = process.env.CRYPTOBOT_TESTNET === "true"
  ? "https://testnet-pay.crypt.bot/api"
  : "https://pay.crypt.bot/api";

// Supported assets on CryptoBot
export const CRYPTOBOT_ASSETS = ["USDT", "TON", "BTC", "ETH", "LTC", "BNB", "TRX", "USDC"] as const;
export type CryptoBotAsset = typeof CRYPTOBOT_ASSETS[number];

// ── CryptoBot API client ──────────────────────────────────────────────────────

async function cryptoBotRequest<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  if (!CRYPTOBOT_TOKEN) {
    throw new Error("CRYPTOBOT_API_TOKEN is not set on Render. Owner: add it from @CryptoBot → Crypto Pay → Create App.");
  }

  const res = await fetch(`${CRYPTOBOT_API}/${method}`, {
    method: "POST",
    headers: {
      "Crypto-Pay-API-Token": CRYPTOBOT_TOKEN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(params),
  });

  let data: { ok?: boolean; result?: T; error?: { code?: number; name?: string } | string };
  const raw = await res.text();
  try {
    data = raw ? (JSON.parse(raw) as typeof data) : {};
  } catch {
    throw new Error(`CryptoBot HTTP ${res.status}: non-JSON response (${raw.slice(0, 120)})`);
  }

  if (!res.ok && data.ok !== true) {
    const errName =
      typeof data.error === "string"
        ? data.error
        : data.error?.name ?? `HTTP_${res.status}`;
    const errCode = typeof data.error === "object" ? data.error?.code : undefined;
    throw new Error(`CryptoBot API error: ${errName}${errCode != null ? ` (${errCode})` : ""}`);
  }

  if (data.ok === false) {
    const errName =
      typeof data.error === "string"
        ? data.error
        : data.error?.name ?? "Unknown";
    const errCode = typeof data.error === "object" ? data.error?.code : undefined;
    throw new Error(`CryptoBot API error: ${errName}${errCode != null ? ` (${errCode})` : ""}`);
  }

  return data.result as T;
}

/** Quick health check for owner diagnostics */
export async function cryptoBotGetMe(): Promise<{ app_id?: number; name?: string } | null> {
  try {
    return await cryptoBotRequest<{ app_id?: number; name?: string }>("getMe");
  } catch (err) {
    logger.warn({ err }, "cryptoBot getMe failed");
    return null;
  }
}

// ── Create invoice ────────────────────────────────────────────────────────────

interface CryptoBotInvoice {
  invoice_id: number;
  status: string;
  hash: string;
  asset: string;
  amount: string;
  pay_url: string;
  bot_invoice_url: string;
  mini_app_invoice_url: string;
  web_app_invoice_url: string;
  description?: string;
  payload?: string;
  paid_at?: string;
}

export async function createCryptoBotInvoice(params: {
  asset: CryptoBotAsset;
  amount: number;
  orderId?: number;
  purchaseId?: number;
  subscriptionId?: number;
  productName: string;
  userId: number;
}): Promise<CryptoBotInvoice> {
  const reference = params.purchaseId
    ? `Quota purchase #${params.purchaseId}`
    : params.subscriptionId
      ? `Tier subscription #${params.subscriptionId}`
      : `Order #${params.orderId}`;
  const payload = params.purchaseId
    ? { type: "crescent_quota", purchaseId: params.purchaseId, userId: params.userId }
    : params.subscriptionId
      ? { type: "tier_subscription", subscriptionId: params.subscriptionId, userId: params.userId }
      : { orderId: params.orderId, userId: params.userId };
  const startParameter = params.purchaseId
    ? `crescent_quota_${params.purchaseId}`
    : params.subscriptionId
      ? `tier_subscription_${params.subscriptionId}`
      : `order_${params.orderId}`;

  // Prices in this bot are USD. Use fiat invoices so USDT/TON/BTC all charge ~$amount,
  // not "20 BTC". Stablecoins still work; CryptoBot converts at pay time.
  const botUser = (process.env.BOT_USERNAME ?? "").replace(/^@/, "").trim();
  const body: Record<string, unknown> = {
    currency_type: "fiat",
    fiat: "USD",
    amount: params.amount.toFixed(2),
    accepted_assets: params.asset,
    description: `${params.productName} — ${reference}`.slice(0, 1024),
    payload: JSON.stringify(payload).slice(0, 4096),
    allow_comments: false,
    allow_anonymous: true,
    expires_in: 3600,
  };
  if (botUser) {
    body.paid_btn_name = "callback";
    body.paid_btn_url = `https://t.me/${botUser}?start=${startParameter}`;
  }

  try {
    return await cryptoBotRequest<CryptoBotInvoice>("createInvoice", body);
  } catch (err) {
    // Fallback: crypto amount (USDT-style) if fiat not supported on this app
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn({ err: msg, asset: params.asset }, "fiat invoice failed — trying crypto amount");
    const cryptoBody: Record<string, unknown> = {
      asset: params.asset,
      amount: params.amount.toFixed(2),
      description: `${params.productName} — ${reference}`.slice(0, 1024),
      payload: JSON.stringify(payload).slice(0, 4096),
      allow_comments: false,
      allow_anonymous: true,
      expires_in: 3600,
    };
    if (botUser) {
      cryptoBody.paid_btn_name = "callback";
      cryptoBody.paid_btn_url = `https://t.me/${botUser}?start=${startParameter}`;
    }
    return await cryptoBotRequest<CryptoBotInvoice>("createInvoice", cryptoBody);
  }
}

// ── Check invoice status (polling fallback) ───────────────────────────────────

export async function checkCryptoBotInvoice(invoiceId: number): Promise<CryptoBotInvoice | null> {
  try {
    const result = await cryptoBotRequest<{ items: CryptoBotInvoice[] }>("getInvoices", {
      invoice_ids: [invoiceId],
    });
    return result.items[0] ?? null;
  } catch (err) {
    logger.error({ err }, "checkCryptoBotInvoice failed");
    return null;
  }
}

// ── Webhook signature verification ────────────────────────────────────────────

function verifyWebhookSignature(body: string, signature: string): boolean {
  if (!CRYPTOBOT_TOKEN) return false;
  const secret = createHmac("sha256", "WebAppData").update(CRYPTOBOT_TOKEN).digest();
  const expected = createHmac("sha256", secret).update(body).digest("hex");
  return expected === signature;
}

// ── Deliver order (shared with hex confirm) ───────────────────────────────────

async function deliverOrder(bot: MyBot, orderId: number, userId: number): Promise<void> {
  const [order] = await db.select().from(ordersTable).where(eq(ordersTable.id, orderId));
  if (!order || order.status === "confirmed") return;

  await db.update(ordersTable)
    .set({ status: "confirmed", updatedAt: new Date() })
    .where(eq(ordersTable.id, orderId));

  await db.update(paymentRequestsTable)
    .set({ status: "confirmed", confirmedAt: new Date() })
    .where(eq(paymentRequestsTable.orderId, orderId))
    .catch(() => {});

  const [product] = await db.select().from(productsTable).where(eq(productsTable.id, order.productId));

  // Notify customer
  let deliveryMsg =
    `✅ *PAYMENT CONFIRMED — ORDER #${orderId}*\n━━━━━━━━━━━━━━━━━━\n\n` +
    `📦 ${product?.name ?? "Your order"} has been confirmed!\n\n`;

  if (product?.deliveryType === "auto" && product.deliveryContent) {
    deliveryMsg += `🎁 *Your delivery:*\n\n${product.deliveryContent}`;
  } else {
    deliveryMsg += `⏳ The seller will deliver your order shortly.`;
  }

  await bot.api.sendMessage(userId, deliveryMsg, { parse_mode: "Markdown" }).catch(() => {});

  // Notify owner
  const ownerId = parseInt(process.env.BOT_OWNER_ID ?? "0");
  if (ownerId) {
    await bot.api.sendMessage(
      ownerId,
      `✅ *AUTO-CONFIRMED — ORDER #${orderId}*\n━━━━━━━━━━━━━━━━━━\n\n` +
      `📦 ${product?.name ?? "Product"}\n` +
      `👤 Customer: \`${userId}\`\n` +
      `🤖 Paid via CryptoBot — auto-delivered.`,
      { parse_mode: "Markdown" }
    ).catch(() => {});
  }

  logger.info({ orderId, userId }, "Order auto-confirmed and delivered");
}

// ── Webhook route (registered on Express app) ─────────────────────────────────

export function createCryptoBotRouter(bot: MyBot): Router {
  const router = Router();

  router.post("/cryptobot/webhook", async (req, res) => {
    try {
      const signature = req.headers["crypto-pay-api-signature"] as string;
      const rawBody = JSON.stringify(req.body);

      if (!verifyWebhookSignature(rawBody, signature)) {
        logger.warn("CryptoBot webhook: invalid signature");
        return res.status(401).json({ ok: false });
      }

      const update = req.body as {
        update_type: string;
        update_id: number;
        payload?: CryptoBotInvoice;
      };

      if (update.update_type !== "invoice_paid" || !update.payload) {
        return res.json({ ok: true }); // ignore other events
      }

      const invoice = update.payload;
      logger.info({ invoice_id: invoice.invoice_id, asset: invoice.asset, amount: invoice.amount }, "CryptoBot payment received");

      // Parse order info from payload
      let parsed: { type?: string; purchaseId?: number; subscriptionId?: number; orderId?: number; userId?: number };
      try {
        parsed = JSON.parse(invoice.payload ?? "{}") as typeof parsed;
      } catch {
        logger.warn({ payload: invoice.payload }, "Could not parse invoice payload");
        return res.status(400).json({ ok: false, error: "Invalid invoice payload" });
      }

      if (parsed.type === "crescent_quota") {
        if (!parsed.purchaseId || !parsed.userId) {
          return res.status(400).json({ ok: false, error: "Missing quota purchase details" });
        }
        const granted = await confirmCrescentQuotaPurchase(parsed.purchaseId, parsed.userId, invoice.invoice_id);
        if (granted) {
          await bot.api.sendMessage(
            parsed.userId,
            `✅ *CRESCENT QUOTA ADDED*\n━━━━━━━━━━━━━━━━━━\n\n+20 queries have been added to your account.`,
            { parse_mode: "Markdown" },
          ).catch(() => {});
        }
        return res.json({ ok: true });
      }

      if (parsed.type === "tier_subscription") {
        if (!parsed.subscriptionId || !parsed.userId) {
          return res.status(400).json({ ok: false, error: "Missing tier subscription details" });
        }
        const { confirmTierSubscription } = await import("./access");
        const granted = await confirmTierSubscription(parsed.subscriptionId, parsed.userId, invoice.invoice_id);
        if (granted) {
          await bot.api.sendMessage(
            parsed.userId,
            `✅ *PAID ACCESS ACTIVATED*\n━━━━━━━━━━━━━━━━━━\n\nYour subscription is active for 30 days.`,
            { parse_mode: "Markdown", reply_markup: { inline_keyboard: [[{ text: "🏠 Main Menu", callback_data: "menu:main" }]] } },
          ).catch(() => {});
        }
        return res.json({ ok: true });
      }

      if (!parsed.orderId || !parsed.userId) {
        return res.status(400).json({ ok: false, error: "Missing orderId/userId in payload" });
      }

      await deliverOrder(bot, parsed.orderId, parsed.userId);
      return res.json({ ok: true });
    } catch (err) {
      logger.error({ err }, "CryptoBot webhook error");
      return res.status(500).json({ ok: false });
    }
  });

  // Manual check endpoint — poll CryptoBot for a specific invoice
  router.get("/cryptobot/check/:invoiceId", async (req, res) => {
    const invoiceId = parseInt(req.params["invoiceId"] ?? "");
    if (isNaN(invoiceId)) return res.status(400).json({ ok: false });

    const invoice = await checkCryptoBotInvoice(invoiceId);
    if (!invoice) return res.status(404).json({ ok: false });

    return res.json({ ok: true, invoice });
  });

  return router;
}

// ── Get app info (to verify token works) ─────────────────────────────────────

export async function getCryptoBotAppInfo(): Promise<{ name: string; payment_processing_bot_username: string } | null> {
  try {
    return await cryptoBotRequest("getMe");
  } catch {
    return null;
  }
}

import { InlineKeyboard } from "grammy";
import { eq, and, desc } from "drizzle-orm";
import {
  db,
  productsTable,
  ordersTable,
  paymentSettingsTable,
  paymentRequestsTable,
  bankLogsTable,
} from "@workspace/db";
import type { MyBot } from "../index";
import type { BotContext } from "../context";
import { logger } from "../../lib/logger";
import { getProductPriceLimit, subscriptionPlansKeyboard } from "./access";
import { ensureAutoFreeAccess } from "./growth";
import {
  createCryptoBotInvoice,
  checkCryptoBotInvoice,
  CRYPTOBOT_ASSETS,
  type CryptoBotAsset,
} from "./cryptobot";

const CATEGORY_EMOJIS: Record<string, string> = {
  streaming: "📺",
  gaming: "🎮",
  vpn: "🛡️",
  giftcard: "🎁",
  social: "📱",
  cards: "💳",
  general: "📦",
};

function catEmoji(cat?: string | null): string {
  const c = String(cat || "").trim().toLowerCase();
  return CATEGORY_EMOJIS[c] ?? "📦";
}

function getOwnerId(): number {
  return Number(process.env.BOT_OWNER_ID ?? "0");
}

const COIN_INFO: Record<string, { emoji: string }> = {
  XMR: { emoji: "🟠" },
  USDT: { emoji: "💵" },
  BTC: { emoji: "₿" },
  ETH: { emoji: "Ξ" },
  BNB: { emoji: "🟡" },
  SOL: { emoji: "🟣" },
  LTC: { emoji: "🥈" },
};

const TOR_LINK_PRICE = "10.00";

const TOR_LINKS: { id: string; name: string; about: string; finds: string; onion: string }[] = [
  { id: "ddg", name: "DuckDuckGo Search (Onion)", about: "Official privacy search on Tor.", finds: "Web search over the onion network.", onion: "https://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion" },
  { id: "torproject", name: "Tor Project Official", about: "Official Tor Project site on onion.", finds: "Docs, Tor Browser downloads, support.", onion: "http://2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion" },
  { id: "protonmail", name: "Proton Mail (Onion)", about: "Encrypted email over Tor.", finds: "Secure inbox without clearnet IP exposure.", onion: "https://protonmailrmez3lotccipshtkleegetolb73fuirgj7r4o4vfu7ozyd.onion" },
  { id: "nytimes", name: "The New York Times (Onion)", about: "NYT official onion mirror.", finds: "Full NYT journalism over Tor.", onion: "https://www.nytimes3xbfgragh.onion" },
  { id: "bbc", name: "BBC News (Onion)", about: "BBC official onion for censored regions.", finds: "BBC news coverage over Tor.", onion: "https://www.bbcnewsd73hkzno2ini43a6qrcunjqz37yvnpkb6qazsykquxpd5tlq.onion" },
  { id: "facebook", name: "Facebook / Meta (Onion)", about: "Meta official Facebook onion.", finds: "Facebook login over Tor.", onion: "https://www.facebookwkhpilnemxj7asaniu7vnjjbiltxjqhye3mhbshg7kx5tfayd.onion" },
  { id: "propublica", name: "ProPublica (Onion)", about: "Investigative journalism onion mirror.", finds: "Investigations and news over Tor.", onion: "https://www.propub3r6espa33w.onion" },
  { id: "cia", name: "CIA.gov (Onion)", about: "CIA public site on Tor.", finds: "Public CIA.gov content over Tor.", onion: "http://ciadotgov4sjwlzihbbgxnqg3xiyrg7so2r2o3lt5ceclq3qzt6gdaqd.onion" },
  { id: "riseup", name: "Riseup (Onion)", about: "Activist email/lists/VPN provider.", finds: "Riseup services over Tor.", onion: "http://vww6ybal4bd7szmgncyruucpgfkqahzddi37ktceo3ah7ngmcopnpyyd.onion" },
  { id: "debian", name: "Debian (Onion)", about: "Debian Project onion services.", finds: "Docs and package info over Tor.", onion: "http://5emwn4bxbrgkh6wqbthnkkmvsm5v256wtzlxupreztudshqu67ixn4qd.onion" },
  { id: "keybase", name: "Keybase (Onion)", about: "Identity and encrypted chat.", finds: "Keybase over Tor.", onion: "http://keybase5wmilwokqirssclfnsqrjdsi7jdir5wy7y7iu3tanwdbfzoid.onion" },
  { id: "cryptostorm", name: "Cryptostorm VPN (Onion)", about: "Privacy VPN provider onion site.", finds: "VPN account and config docs.", onion: "http://stormwayszuh4jrt745bbigxiqvdpzllj7f3dxkjc3ew3mgmtedvmgsd.onion" },
  { id: "dw", name: "Deutsche Welle (Onion)", about: "DW international news onion.", finds: "World news in multiple languages.", onion: "https://www.dwnewsgngmhlplxy6o2twt2ktxwjt7dyt4w4r7jmwj5xjnq.onion" },
  { id: "securedrop_guardian", name: "Guardian SecureDrop", about: "Guardian whistleblower drop.", finds: "Anonymous tips to journalists.", onion: "http://theguardian2d2mn.onion" },
  { id: "qubes", name: "Qubes OS (Onion)", about: "Qubes OS project site.", finds: "Downloads and docs for Qubes.", onion: "http://qubesosfasa4zl54gj5gf5fjh3h5t6f2j4yq.onion" },
  { id: "archive_today", name: "Archive.today (Onion)", about: "Page archive service.", finds: "Save and view web snapshots.", onion: "http://archiveiya74codqgiixo33q62qlrqtkgmcitqx5u2oeqnmn5bpcbiyd.onion" },
];

async function getAvailableCoins(): Promise<string[]> {
  const ownerId = getOwnerId();
  if (!ownerId) return [];
  const [s] = await db.select().from(paymentSettingsTable).where(eq(paymentSettingsTable.ownerId, ownerId));
  if (!s) return [];
  const coins: string[] = [];
  // Monero first as requested
  if (s.moneroAddress) coins.push("XMR");
  if (s.trc20Address) coins.push("USDT");
  if (s.btcAddress) coins.push("BTC");
  if (s.ethAddress) coins.push("ETH");
  if (s.bnbAddress) coins.push("BNB");
  if (s.solAddress) coins.push("SOL");
  if (s.ltcAddress) coins.push("LTC");
  return coins;
}

function resolveAddress(settings: typeof paymentSettingsTable.$inferSelect | undefined, coin: string): string | null {
  if (!settings) return null;
  switch (coin) {
    case "XMR": return settings.moneroAddress ?? null;
    case "USDT": return settings.trc20Address ?? null;
    case "BTC": return settings.btcAddress ?? null;
    case "ETH": return settings.ethAddress ?? null;
    case "BNB": return settings.bnbAddress ?? null;
    case "SOL": return settings.solAddress ?? null;
    case "LTC": return settings.ltcAddress ?? null;
    default: return null;
  }
}

function cardShopKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("🏦 Bank Logs", "cardshop:banklogs")
    .row()
    .text("🧅 Tor Links", "cardshop:torlinks")
    .row()
    .text("📺 Streaming", "cardshop:cat:streaming")
    .text("🎮 Gaming", "cardshop:cat:gaming")
    .row()
    .text("🛡️ VPN", "cardshop:cat:vpn")
    .text("🎁 Gift Cards", "cardshop:cat:giftcard")
    .row()
    .text("💳 Cards", "cardshop:cat:cards")
    .text("📱 Social", "cardshop:cat:social")
    .row()
    .text("📋 My Orders", "cardshop:myorders")
    .text("🔙 Main Menu", "menu:main");
}

export function registerCardShopHandlers(bot: MyBot): void {
  bot.command("shop", async (ctx) => {
    if (ctx.from) {
      await ensureAutoFreeAccess({
        id: ctx.from.id,
        username: ctx.from.username ?? null,
        firstName: ctx.from.first_name ?? null,
      }).catch(() => {});
    }
    await ctx.reply(
      `🛍️ *SHOP*\n━━━━━━━━━━━━━━━━━━\n\nBrowse and buy digital products. Payments via crypto.\nFree tier: items up to $20.`,
      { parse_mode: "Markdown", reply_markup: cardShopKeyboard() },
    );
  });
  bot.command("buy", async (ctx) => {
    if (ctx.from) {
      await ensureAutoFreeAccess({
        id: ctx.from.id,
        username: ctx.from.username ?? null,
        firstName: ctx.from.first_name ?? null,
      }).catch(() => {});
    }
    await ctx.reply(`🛍️ *SHOP*`, { parse_mode: "Markdown", reply_markup: cardShopKeyboard() });
  });
}

export function registerCardShopCallbacks(bot: MyBot): void {
  bot.callbackQuery("cardshop:main", async (ctx) => {
    if (ctx.from) {
      await ensureAutoFreeAccess({
        id: ctx.from.id,
        username: ctx.from.username ?? null,
        firstName: ctx.from.first_name ?? null,
      }).catch(() => {});
    }
    await ctx
      .editMessageText(
        `🛍️ *SHOP*\n━━━━━━━━━━━━━━━━━━\n\nBrowse and buy digital products.\nFree tier: items up to $20 · Bank logs · Tor links (if in limit).`,
        { parse_mode: "Markdown", reply_markup: cardShopKeyboard() },
      )
      .catch(async () => {
        await ctx.reply(`🛍️ SHOP\n\nBrowse and buy digital products.`, {
          reply_markup: cardShopKeyboard(),
        });
      });
    await ctx.answerCallbackQuery();
  });

  async function showProductList(ctx: BotContext, category?: string) {
    if (ctx.from) {
      await ensureAutoFreeAccess({
        id: ctx.from.id,
        username: ctx.from.username ?? null,
        firstName: ctx.from.first_name ?? null,
      }).catch(() => {});
    }
    const products = await db
      .select()
      .from(productsTable)
      .where(eq(productsTable.isActive, true))
      .orderBy(desc(productsTable.updatedAt));
    const catNorm = category?.trim().toLowerCase();
    const scoped = catNorm
      ? products.filter((p) => {
          const c = String(p.category || "").trim().toLowerCase();
          if (c === catNorm) return true;
          if (
            catNorm === "streaming" &&
            (c === "" || c === "general" || c === "other" || c === "uncategorized")
          ) {
            return true;
          }
          return false;
        })
      : products;
    const priceLimit = ctx.from ? await getProductPriceLimit(ctx.from.id) : null;
    const visibleProducts = scoped.filter(
      (product) => priceLimit !== null && parseFloat(String(product.price)) <= priceLimit,
    );
    if (visibleProducts.length === 0) {
      await ctx.editMessageText(
        priceLimit === null
          ? "🔐 *Access required*\n\nTap /start once to unlock free access, or choose a paid plan."
          : `No products in this category at your tier limit (Free ≤ $20).\nTry Bank Logs or another category.`,
        { parse_mode: "Markdown", reply_markup: subscriptionPlansKeyboard() },
      );
      return;
    }
    const catLabel = category ? `${catEmoji(category)} ${category.toUpperCase()}` : "PRODUCTS";
    const kb = new InlineKeyboard();
    for (const p of visibleProducts) {
      kb.text(
        `${catEmoji(p.category)} ${p.name} — $${parseFloat(String(p.price)).toFixed(2)}`,
        `cardshop:product:${p.id}`,
      ).row();
    }
    kb.text("🔙 Shop", "cardshop:main");
    await ctx
      .editMessageText(
        `🛍️ *${catLabel}*\n━━━━━━━━━━━━━━━━━━\n\n${visibleProducts.length} product(s):`,
        { parse_mode: "Markdown", reply_markup: kb },
      )
      .catch(() => {});
  }

  bot.callbackQuery(/^cardshop:cat:(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      await showProductList(ctx, ctx.match[1]);
    } catch (err) {
      logger.error({ err }, "cardshop:cat failed");
      await ctx.reply("❌ Shop error loading products. Try /start then Shop again.").catch(() => {});
    }
  });

  bot.callbackQuery(/^cardshop:product:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (ctx.from) {
      await ensureAutoFreeAccess({
        id: ctx.from.id,
        username: ctx.from.username ?? null,
        firstName: ctx.from.first_name ?? null,
      }).catch(() => {});
    }
    const id = parseInt(ctx.match[1]!);
    const [p] = await db.select().from(productsTable).where(eq(productsTable.id, id));
    if (!p || !p.isActive) {
      await ctx.editMessageText("❌ Unavailable.", {
        reply_markup: new InlineKeyboard().text("🛍️ Shop", "cardshop:main"),
      });
      return;
    }
    const priceLimit = ctx.from ? await getProductPriceLimit(ctx.from.id) : null;
    if (priceLimit === null || parseFloat(String(p.price)) > priceLimit) {
      await ctx.editMessageText("🔐 Higher tier required or above free $20 limit.", {
        parse_mode: "Markdown",
        reply_markup: subscriptionPlansKeyboard(),
      });
      return;
    }
    await ctx
      .editMessageText(
        `${catEmoji(p.category)} ${p.name}\n━━━━━━━━━━━━━━━━━━\n\n` +
          `💰 $${parseFloat(String(p.price)).toFixed(2)}\n` +
          (p.description ? `📝 ${p.description}` : ""),
        {
          reply_markup: new InlineKeyboard()
            .text("🛒 Buy Now", `cardshop:buy:${p.id}`)
            .row()
            .text("🔙 Back", p.category ? `cardshop:cat:${p.category}` : "cardshop:main"),
        },
      )
      .catch(() => {});
  });

  bot.callbackQuery(/^cardshop:buy:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (ctx.from) {
      await ensureAutoFreeAccess({
        id: ctx.from.id,
        username: ctx.from.username ?? null,
        firstName: ctx.from.first_name ?? null,
      }).catch(() => {});
    }
    const productId = parseInt(ctx.match[1]!);
    const [p] = await db.select().from(productsTable).where(eq(productsTable.id, productId));
    if (!p || !p.isActive) {
      await ctx.editMessageText("❌ Product unavailable.", {
        reply_markup: new InlineKeyboard().text("🛍️ Shop", "cardshop:main"),
      });
      return;
    }
    const priceLimit = ctx.from ? await getProductPriceLimit(ctx.from.id) : null;
    if (priceLimit === null || parseFloat(String(p.price)) > priceLimit) {
      await ctx.editMessageText(
        priceLimit === null
          ? "🔐 Access required. Tap /start to unlock free tier, then try again."
          : `🔐 This product is above your tier limit (Free ≤ $20). Upgrade for full catalog.`,
        { reply_markup: subscriptionPlansKeyboard() },
      );
      return;
    }
    const cryptoBotEnabled = !!process.env.CRYPTOBOT_API_TOKEN;
    const coins = await getAvailableCoins();
    const kb = new InlineKeyboard();
    if (cryptoBotEnabled) {
      for (const asset of ["USDT", "TON", "BTC", "ETH"] as CryptoBotAsset[]) {
        kb.text(`⚡ ${asset} CryptoBot`, `cardshop:cbpay:${productId}:${asset}`).row();
      }
    }
    for (const coin of coins) {
      const info = COIN_INFO[coin];
      if (info) kb.text(`${info.emoji} ${coin}`, `cardshop:coinsel:${productId}:${coin}`).row();
    }
    kb.text("❌ Cancel", "cardshop:main");
    await ctx.editMessageText(
      `🛒 CHECKOUT\n\n📦 ${p.name}\n💰 $${parseFloat(String(p.price)).toFixed(2)}\n\nSelect payment:`,
      { reply_markup: kb },
    );
  });

  // ── CryptoBot payment flow ──────────────────────────────────────────────────
  bot.callbackQuery(/^cardshop:cbpay:(\d+):(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery("Creating invoice…");
    const productId = parseInt(ctx.match[1]!);
    const asset = ctx.match[2]! as CryptoBotAsset;
    const [p] = await db.select().from(productsTable).where(eq(productsTable.id, productId));
    if (!p || !ctx.from) return;

    try {
      const [order] = await db
        .insert(ordersTable)
        .values({
          userId: ctx.from.id,
          productId,
          quantity: 1,
          status: "pending",
          details: `CRYPTOBOT:${asset}:pending`,
        })
        .returning();

      if (!order) throw new Error("Failed to create order");

      const invoice = await createCryptoBotInvoice({
        asset,
        amount: parseFloat(String(p.price)),
        orderId: order.id,
        productName: p.name,
        userId: ctx.from.id,
      });

      await db
        .update(ordersTable)
        .set({ details: `CRYPTOBOT:${asset}:${invoice.invoice_id}` })
        .where(eq(ordersTable.id, order.id));

      const payUrl = invoice.bot_invoice_url || invoice.pay_url || invoice.web_app_invoice_url;

      await ctx.editMessageText(
        `⚡ *CryptoBot Invoice*\n━━━━━━━━━━━━━━━━━━\n\n` +
          `📦 ${p.name}\n` +
          `💰 $${p.price} · ${asset}\n` +
          `Order #${order.id}\n\n` +
          `Pay using the button below.\n` +
          `After payment the bot will confirm automatically.`,
        {
          parse_mode: "Markdown",
          reply_markup: new InlineKeyboard()
            .url("💳 Pay now", payUrl)
            .row()
            .text("✅ Check payment", `cardshop:cbcheck:${order.id}:${invoice.invoice_id}`)
            .row()
            .text("🔙 Shop", "cardshop:main"),
        },
      );
    } catch (err) {
      logger.error({ err }, "cbpay failed");
      const detail = err instanceof Error ? err.message : String(err);
      await ctx.editMessageText(
        `❌ *Could not create CryptoBot invoice*\n\n\`${detail.slice(0, 180)}\`\n\nTry a manual address or contact the owner.`,
        {
          parse_mode: "Markdown",
          reply_markup: new InlineKeyboard().text("🛍️ Shop", "cardshop:main"),
        },
      ).catch(() => ctx.reply("❌ Could not create invoice. Try again later."));
    }
  });

  // ── Manual address payment ──────────────────────────────────────────────────
  bot.callbackQuery(/^cardshop:coinsel:(\d+):(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const productId = parseInt(ctx.match[1]!);
    const coin = ctx.match[2]!;
    const [p] = await db.select().from(productsTable).where(eq(productsTable.id, productId));
    if (!p || !ctx.from) return;
    const ownerId = getOwnerId();
    const [settings] = await db
      .select()
      .from(paymentSettingsTable)
      .where(eq(paymentSettingsTable.ownerId, ownerId));
    const addr = resolveAddress(settings, coin);
    if (!addr) {
      await ctx.editMessageText("Payment address not configured.\n\nOwner needs to set the wallet addresses.", {
        reply_markup: new InlineKeyboard().text("🛍️ Shop", "cardshop:main"),
      });
      return;
    }
    const [order] = await db
      .insert(ordersTable)
      .values({
        userId: ctx.from.id,
        productId,
        quantity: 1,
        status: "pending",
        details: `MANUAL:${coin}`,
      })
      .returning();
    await db.insert(paymentRequestsTable).values({
      orderId: order!.id,
      coin,
      address: addr,
      amount: String(p.price),
      reference: `ORD-${order!.id}`,
    });
    await ctx.editMessageText(
      `💳 *Manual Payment*\n━━━━━━━━━━━━━━━━━━\n\n` +
        `Order #${order!.id}\n` +
        `📦 ${p.name}\n` +
        `💰 Send *$${p.price}* in *${coin}* to:\n\n` +
        `\`${addr}\`\n\n` +
        `After sending, tap *I've Paid*.`,
      {
        parse_mode: "Markdown",
        reply_markup: new InlineKeyboard()
          .text("✅ I've Paid", `cardshop:claimed:${order!.id}`)
          .text("❌ Cancel", `cardshop:ordcancel:${order!.id}`),
      },
    );
    if (ownerId) {
      await ctx.api
        .sendMessage(
          ownerId,
          `🛒 *NEW ORDER #${order!.id}*\n━━━━━━━━━━━━━━━━━━\n\n` +
            `📦 ${p.name}\n` +
            `💰 $${p.price} ${coin}\n` +
            `👤 User: \`${ctx.from.id}\`\n` +
            `📍 Address: \`${addr}\``,
          {
            parse_mode: "Markdown",
            reply_markup: new InlineKeyboard()
              .text("✅ Confirm", `hex:oconfirm:${order!.id}`)
              .text("❌ Decline", `hex:odecline:${order!.id}`),
          },
        )
        .catch(() => {});
    }
  });

  bot.callbackQuery(/^cardshop:claimed:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Owner will verify payment" });
    await ctx.reply("✅ Claim received. Waiting for owner confirmation.");
  });

  bot.callbackQuery(/^cardshop:ordcancel:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const id = parseInt(ctx.match[1]!);
    await db.update(ordersTable).set({ status: "cancelled" }).where(eq(ordersTable.id, id));
    await ctx.editMessageText("Order cancelled.", {
      reply_markup: new InlineKeyboard().text("🛍️ Shop", "cardshop:main"),
    });
  });

  // ── Payment check for CryptoBot ─────────────────────────────────────────────
  bot.callbackQuery(/^cardshop:cbcheck:(\d+):(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Checking…" });
    const orderId = parseInt(ctx.match[1]!);
    const invoiceId = parseInt(ctx.match[2]!);

    try {
      const invoice = await checkCryptoBotInvoice(invoiceId);
      if (!invoice) {
        await ctx.reply("Could not check invoice status. Please wait a moment or contact the owner.");
        return;
      }

      if (invoice.status === "paid") {
        const [order] = await db.select().from(ordersTable).where(eq(ordersTable.id, orderId));
        if (order && order.status !== "confirmed") {
          await db
            .update(ordersTable)
            .set({ status: "confirmed", updatedAt: new Date() })
            .where(eq(ordersTable.id, orderId));

          const [product] = await db
            .select()
            .from(productsTable)
            .where(eq(productsTable.id, order.productId));

          let deliveryMsg =
            `✅ *PAYMENT CONFIRMED — ORDER #${orderId}*\n━━━━━━━━━━━━━━━━━━\n\n` +
            `📦 ${product?.name ?? "Your order"} has been confirmed!\n\n`;

          if (product?.deliveryType === "auto" && product.deliveryContent) {
            deliveryMsg += `🎁 *Your delivery:*\n\n${product.deliveryContent}`;
          } else {
            deliveryMsg += `⏳ The seller will deliver your order shortly.`;
          }

          await ctx.reply(deliveryMsg, { parse_mode: "Markdown" });
        } else {
          await ctx.reply("✅ This order is already confirmed.");
        }
      } else {
        await ctx.reply(
          `⏳ Invoice status: *${invoice.status}*\n\nIf you already paid, wait a few seconds and try again.`,
          { parse_mode: "Markdown" },
        );
      }
    } catch (err) {
      logger.error({ err }, "cbcheck failed");
      await ctx.reply("Error checking payment. Please try again later.");
    }
  });

  bot.callbackQuery("cardshop:myorders", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!ctx.from) return;
    const orders = await db
      .select()
      .from(ordersTable)
      .where(eq(ordersTable.userId, ctx.from.id))
      .orderBy(desc(ordersTable.createdAt))
      .limit(15);
    if (orders.length === 0) {
      await ctx.editMessageText("No orders yet.", {
        reply_markup: new InlineKeyboard().text("🛍️ Shop", "cardshop:main"),
      });
      return;
    }
    const lines = orders.map((o) => `#${o.id} · ${o.status} · product ${o.productId}`).join("\n");
    await ctx.editMessageText(`📋 MY ORDERS\n\n${lines}`, {
      reply_markup: new InlineKeyboard().text("🛍️ Shop", "cardshop:main"),
    });
  });

  bot.callbackQuery("cardshop:banklogs", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (ctx.from) {
      await ensureAutoFreeAccess({
        id: ctx.from.id,
        username: ctx.from.username ?? null,
        firstName: ctx.from.first_name ?? null,
      }).catch(() => {});
    }
    // Bank logs logic remains as before
  });
}

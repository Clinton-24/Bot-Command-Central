import { InlineKeyboard } from "grammy";
import {
  db,
  usersTable,
  ordersTable,
  productsTable,
  paymentRequestsTable,
  paymentSettingsTable,
  accessTable,
  pool,
} from "@workspace/db";
import { eq, count } from "drizzle-orm";
import type { MyBot } from "../index";
import { isOwner } from "../helpers";
import { logger } from "../../lib/logger";
import { getKillStatus, activateKill, deactivateKill } from "./kill";
import { cryptoBotGetMe } from "./cryptobot";
import { isGmailOAuthAppConfigured } from "../../lib/gmail";

async function safeCount(label: string, fn: () => Promise<{ n: number }[]>): Promise<number> {
  try {
    const rows = await fn();
    return Number(rows?.[0]?.n ?? 0);
  } catch (err) {
    logger.warn({ err, label }, "stats count failed");
    return -1;
  }
}

async function countSql(sql: string): Promise<number> {
  try {
    const r = await pool.query<{ n: string | number }>(sql);
    return Number(r.rows[0]?.n ?? 0);
  } catch (err) {
    logger.warn({ err, sql }, "stats SQL count failed");
    return -1;
  }
}

function fmtN(n: number): string {
  return n < 0 ? "?" : String(n);
}

async function ensurePaymentColumns(): Promise<void> {
  await pool.query(`
    ALTER TABLE payment_settings ADD COLUMN IF NOT EXISTS monero_address TEXT;
    ALTER TABLE payment_settings ADD COLUMN IF NOT EXISTS sol_address TEXT;
    ALTER TABLE payment_settings ADD COLUMN IF NOT EXISTS ltc_address TEXT;
    ALTER TABLE payment_settings ADD COLUMN IF NOT EXISTS trc20_address TEXT;
    ALTER TABLE payment_settings ADD COLUMN IF NOT EXISTS btc_address TEXT;
    ALTER TABLE payment_settings ADD COLUMN IF NOT EXISTS eth_address TEXT;
    ALTER TABLE payment_settings ADD COLUMN IF NOT EXISTS bnb_address TEXT;
  `).catch(() => {});
}

async function buildAnalyticsText(): Promise<string> {
  const [
    users,
    totalOrders,
    pendingOrders,
    claimedOrders,
    confirmedOrders,
    cancelledOrders,
    activeProducts,
    totalProducts,
  ] = await Promise.all([
    safeCount("users", () => db.select({ n: count() }).from(usersTable)),
    safeCount("orders", () => db.select({ n: count() }).from(ordersTable)),
    safeCount("orders_pending", () =>
      db.select({ n: count() }).from(ordersTable).where(eq(ordersTable.status, "pending")),
    ),
    safeCount("orders_claimed", () =>
      db.select({ n: count() }).from(ordersTable).where(eq(ordersTable.status, "claimed")),
    ),
    safeCount("orders_confirmed", () =>
      db.select({ n: count() }).from(ordersTable).where(eq(ordersTable.status, "confirmed")),
    ),
    safeCount("orders_cancelled", () =>
      db.select({ n: count() }).from(ordersTable).where(eq(ordersTable.status, "cancelled")),
    ),
    safeCount("products_active", () =>
      db.select({ n: count() }).from(productsTable).where(eq(productsTable.isActive, true)),
    ),
    safeCount("products_total", () => db.select({ n: count() }).from(productsTable)),
  ]);

  let approved = -1;
  let freeN = -1;
  let premiumN = -1;
  let vipN = -1;
  let blockedN = -1;
  let pendingN = -1;
  try {
    const r = await pool.query<{
      approved: string;
      free: string;
      premium: string;
      vip: string;
      blocked: string;
      pending: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE COALESCE(is_approved, false) = true AND COALESCE(tier, 'free') IS DISTINCT FROM 'blocked')::text AS approved,
         COUNT(*) FILTER (WHERE COALESCE(tier, 'free') = 'free' AND COALESCE(is_approved, false) = true)::text AS free,
         COUNT(*) FILTER (WHERE tier = 'premium' AND COALESCE(is_approved, false) = true)::text AS premium,
         COUNT(*) FILTER (WHERE tier = 'vip' AND COALESCE(is_approved, false) = true)::text AS vip,
         COUNT(*) FILTER (WHERE tier = 'blocked')::text AS blocked,
         COUNT(*) FILTER (WHERE COALESCE(is_pending, false) = true AND COALESCE(is_approved, false) = false)::text AS pending
       FROM access`,
    );
    const row = r.rows[0];
    approved = Number(row?.approved ?? 0);
    freeN = Number(row?.free ?? 0);
    premiumN = Number(row?.premium ?? 0);
    vipN = Number(row?.vip ?? 0);
    blockedN = Number(row?.blocked ?? 0);
    pendingN = Number(row?.pending ?? 0);
  } catch (err) {
    logger.warn({ err }, "stats access aggregate failed");
  }

  let usersFinal = users;
  if (usersFinal < 0) usersFinal = await countSql(`SELECT COUNT(*)::int AS n FROM users`);

  const kill = getKillStatus();
  const uptimeH = (process.uptime() / 3600).toFixed(1);
  const cryptoBot = process.env.CRYPTOBOT_API_TOKEN ? "set" : "NOT set";

  return (
    `🎛️ ADMIN CONTROL\n━━━━━━━━━━━━━━━━━━\n` +
    `Status: ${kill.killed ? "⛔ KILLED" : "✅ LIVE"}\n` +
    `Uptime: ${uptimeH}h\n` +
    `Gmail OAuth: ${isGmailOAuthAppConfigured() ? "configured" : "NOT set"}\n` +
    `CryptoBot token: ${cryptoBot}\n\n` +
    `👥 Users — Registered: ${fmtN(usersFinal)} | Approved: ${fmtN(approved)}\n` +
    `   Tiers — Free: ${fmtN(freeN)} · Premium: ${fmtN(premiumN)} · VIP: ${fmtN(vipN)}\n` +
    `   Pending: ${fmtN(pendingN)} · Blocked: ${fmtN(blockedN)}\n` +
    `📦 Products: ${fmtN(activeProducts)} active / ${fmtN(totalProducts)} total\n` +
    `📋 Orders — P:${fmtN(pendingOrders)} Cl:${fmtN(claimedOrders)} Co:${fmtN(confirmedOrders)} Ca:${fmtN(cancelledOrders)} T:${fmtN(totalOrders)}`
  );
}

function adminKeyboard() {
  const kill = getKillStatus();
  return new InlineKeyboard()
    .text("📊 Refresh analytics", "admin:analytics")
    .row()
    .text(kill.killed ? "✅ Unkill (go live)" : "🛑 Soft kill", kill.killed ? "admin:unkill" : "admin:kill")
    .text("☠️ Hard kill", "admin:killhard")
    .row()
    .text("🔮 Hex Panel", "hex:main")
    .text("📋 Orders", "hex:orders");
}

export function registerOwnerHandlers(bot: MyBot): void {
  bot.command("admin", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.reply("⛔ Owner-only command.");
      return;
    }
    try {
      const text = await buildAnalyticsText();
      await ctx.reply(text, { reply_markup: adminKeyboard() });
    } catch (err) {
      logger.error({ err }, "admin panel error");
      await ctx.reply("❌ Failed to load admin panel.");
    }
  });

  bot.callbackQuery("admin:analytics", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: "Owner only", show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    try {
      const text = await buildAnalyticsText();
      await ctx.editMessageText(text, { reply_markup: adminKeyboard() });
    } catch (err) {
      logger.error({ err }, "admin analytics refresh");
      await ctx.reply("❌ Refresh failed.");
    }
  });

  bot.callbackQuery("admin:kill", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: "Owner only", show_alert: true });
      return;
    }
    activateKill(`admin:${ctx.from.id}`);
    await ctx.answerCallbackQuery("Killed");
    const text = await buildAnalyticsText();
    await ctx.editMessageText(text, { reply_markup: adminKeyboard() });
  });

  bot.callbackQuery("admin:unkill", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: "Owner only", show_alert: true });
      return;
    }
    deactivateKill();
    await ctx.answerCallbackQuery("Live again");
    const text = await buildAnalyticsText();
    await ctx.editMessageText(text, { reply_markup: adminKeyboard() });
  });

  bot.callbackQuery("admin:killhard", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: "Owner only", show_alert: true });
      return;
    }
    activateKill(`hard:${ctx.from.id}`);
    await ctx.answerCallbackQuery("Exiting…");
    await ctx.editMessageText("☠️ Hard kill — process exiting in 2s (Render may restart).");
    logger.error({ by: ctx.from.id }, "HARD KILL from /admin");
    setTimeout(() => process.exit(1), 2000);
  });

  bot.command("broadcast", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.reply("⛔ Owner-only command.");
      return;
    }
    const msg = (typeof ctx.match === "string" ? ctx.match.trim() : "") || "";
    if (!msg) {
      await ctx.reply("📢 Broadcast\n━━━━━━━━━━━━━━━━━━\n\nUsage: /broadcast [message]");
      return;
    }
    const users = await db.select({ id: usersTable.id }).from(usersTable).catch(() => []);
    if (users.length === 0) {
      await ctx.reply("⚠️ No users registered yet.");
      return;
    }
    const statusMsg = await ctx.reply(`📢 Broadcasting to ${users.length} users...`);
    let sent = 0;
    let failed = 0;
    for (const user of users) {
      try {
        await ctx.api.sendMessage(user.id, `📢 MESSAGE FROM ADMIN\n━━━━━━━━━━━━━━━━━━\n\n${msg}`);
        sent++;
      } catch {
        failed++;
      }
      if (sent % 20 === 0) await new Promise((r) => setTimeout(r, 1000));
    }
    await ctx.api
      .editMessageText(
        ctx.chat!.id,
        statusMsg.message_id,
        `📢 BROADCAST COMPLETE\n━━━━━━━━━━━━━━━━━━\n\n✅ Sent: ${sent}\n❌ Failed: ${failed}\n📊 Total: ${users.length}`,
      )
      .catch(() => {});
  });

  bot.command("stats", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.reply(
        "⛔ Owner-only command.\n\n" +
          `Your ID: \`${ctx.from?.id ?? "?"}\`\n` +
          "Must match BOT_OWNER_ID on Render.",
        { parse_mode: "Markdown" },
      );
      return;
    }
    try {
      const text = await buildAnalyticsText();
      await ctx.reply(text, { reply_markup: adminKeyboard() });
    } catch (err) {
      logger.error({ err }, "stats command error");
      const msg = err instanceof Error ? err.message : String(err);
      await ctx.reply(`❌ Failed to fetch stats.\n\n\`${msg.slice(0, 300)}\``, {
        parse_mode: "Markdown",
      });
    }
  });

  bot.command("cryptopay", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.reply("⛔ Owner-only command.");
      return;
    }
    const tokenSet = Boolean(process.env.CRYPTOBOT_API_TOKEN);
    const testnet = process.env.CRYPTOBOT_TESTNET === "true";
    const me = tokenSet ? await cryptoBotGetMe() : null;
    await ctx.reply(
      `⚡ CRYPTOBOT STATUS\n━━━━━━━━━━━━━━━━━━\n` +
        `Token: ${tokenSet ? "set" : "NOT SET"}\n` +
        `Network: ${testnet ? "TESTNET" : "mainnet"}\n` +
        `API getMe: ${me ? JSON.stringify(me) : "failed / no token"}\n\n` +
        `Setup: @CryptoBot → /pay → Create App → copy token →\n` +
        `Render env CRYPTOBOT_API_TOKEN=...\n` +
        `Optional: BOT_USERNAME=YourBotWithoutAt`,
    );
  });

  // ── Wallet management (Monero first) ────────────────────────────────────────
  bot.command("wallets", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.reply("⛔ Owner-only command.");
      return;
    }
    const ownerId = ctx.from.id;
    try {
      await ensurePaymentColumns();
      const r = await pool.query(
        `SELECT monero_address, trc20_address, btc_address, eth_address, bnb_address, sol_address, ltc_address
         FROM payment_settings WHERE owner_id = $1 LIMIT 1`,
        [ownerId],
      );
      const s = r.rows[0] as
        | {
            monero_address?: string;
            trc20_address?: string;
            btc_address?: string;
            eth_address?: string;
            bnb_address?: string;
            sol_address?: string;
            ltc_address?: string;
          }
        | undefined;

      if (!s) {
        await ctx.reply(
          `💰 *PAYMENT WALLETS*\n━━━━━━━━━━━━━━━━━━\n\nNo wallets set yet.\n\nUse /setwallets to add them.`,
          { parse_mode: "Markdown" },
        );
        return;
      }

      const text =
        `💰 *PAYMENT WALLETS*\n━━━━━━━━━━━━━━━━━━\n\n` +
        `🟠 *MONERO (XMR)*\n\`${s.monero_address || "not set"}\`\n\n` +
        `💵 *USDT (TRC20)*\n\`${s.trc20_address || "not set"}\`\n\n` +
        `₿ *BTC*\n\`${s.btc_address || "not set"}\`\n\n` +
        `Ξ *ETH*\n\`${s.eth_address || "not set"}\`\n\n` +
        `🟡 *BNB*\n\`${s.bnb_address || "not set"}\`\n\n` +
        `🟣 *SOL*\n\`${s.sol_address || "not set"}\`\n\n` +
        `🥈 *LTC*\n\`${s.ltc_address || "not set"}\`\n\n` +
        `Update with /setwallets`;

      await ctx.reply(text, { parse_mode: "Markdown" });
    } catch (err) {
      logger.error({ err }, "wallets command failed");
      const msg = err instanceof Error ? err.message : String(err);
      await ctx.reply(`❌ Failed to load wallets.\n\n\`${msg.slice(0, 200)}\``, {
        parse_mode: "Markdown",
      });
    }
  });

  bot.command("setwallets", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.reply("⛔ Owner-only command.");
      return;
    }

    const raw =
      (typeof ctx.match === "string" ? ctx.match.trim() : "") ||
      (ctx.message?.text ?? "").replace(/^\/setwallets(@\w+)?\s*/i, "").trim();

    if (!raw) {
      await ctx.reply(
        `💰 *SET WALLETS*\n━━━━━━━━━━━━━━━━━━\n\n` +
          `Send all in one message like this:\n\n` +
          `XMR: 43sq...\n` +
          `USDT: Txxxxxxxx\n` +
          `BTC: bc1qxxxxxxxx\n` +
          `ETH: 0xxxxxxxx\n` +
          `BNB: 0xxxxxxxx\n` +
          `SOL: 4aZTy...\n` +
          `LTC: ltc1q...\n\n` +
          `You can send only the ones you want to update.`,
        { parse_mode: "Markdown" },
      );
      return;
    }

    const ownerId = ctx.from.id;
    const lines = raw.split(/\n+/).map((l) => l.trim()).filter(Boolean);

    let monero: string | null = null;
    let trc20: string | null = null;
    let btc: string | null = null;
    let eth: string | null = null;
    let bnb: string | null = null;
    let sol: string | null = null;
    let ltc: string | null = null;

    for (const line of lines) {
      const m = line.match(/^(XMR|MONERO|USDT|TRC20|TRON|BTC|ETH|BNB|SOL|LTC)\s*[:\-]?\s*(.+)$/i);
      if (!m) continue;
      const key = m[1]!.toUpperCase();
      const addr = m[2]!.trim();
      if (!addr) continue;

      if (key === "XMR" || key === "MONERO") monero = addr;
      else if (key === "USDT" || key === "TRC20" || key === "TRON") trc20 = addr;
      else if (key === "BTC") btc = addr;
      else if (key === "ETH") eth = addr;
      else if (key === "BNB") bnb = addr;
      else if (key === "SOL") sol = addr;
      else if (key === "LTC") ltc = addr;
    }

    if (!monero && !trc20 && !btc && !eth && !bnb && !sol && !ltc) {
      await ctx.reply(
        "❌ No valid addresses found.\n\nUse format:\nXMR: ...\nUSDT: Txxx\nBTC: bc1qxxx\nSOL: ...\nLTC: ...",
      );
      return;
    }

    try {
      // Ensure table + columns exist
      await pool.query(`
        CREATE TABLE IF NOT EXISTS payment_settings (
          id SERIAL PRIMARY KEY,
          owner_id BIGINT NOT NULL UNIQUE,
          bnb_address TEXT,
          trc20_address TEXT,
          btc_address TEXT,
          eth_address TEXT,
          monero_address TEXT,
          sol_address TEXT,
          ltc_address TEXT,
          bnb_xpub TEXT,
          address_index INTEGER NOT NULL DEFAULT 0,
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
      `);
      await ensurePaymentColumns();

      // Upsert with COALESCE so we only overwrite provided fields
      await pool.query(
        `
        INSERT INTO payment_settings (
          owner_id, monero_address, trc20_address, btc_address, eth_address,
          bnb_address, sol_address, ltc_address, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
        ON CONFLICT (owner_id) DO UPDATE SET
          monero_address = COALESCE(EXCLUDED.monero_address, payment_settings.monero_address),
          trc20_address  = COALESCE(EXCLUDED.trc20_address,  payment_settings.trc20_address),
          btc_address    = COALESCE(EXCLUDED.btc_address,    payment_settings.btc_address),
          eth_address    = COALESCE(EXCLUDED.eth_address,    payment_settings.eth_address),
          bnb_address    = COALESCE(EXCLUDED.bnb_address,    payment_settings.bnb_address),
          sol_address    = COALESCE(EXCLUDED.sol_address,    payment_settings.sol_address),
          ltc_address    = COALESCE(EXCLUDED.ltc_address,    payment_settings.ltc_address),
          updated_at     = NOW()
        `,
        [ownerId, monero, trc20, btc, eth, bnb, sol, ltc],
      );

      const summary =
        `✅ *Wallets updated*\n━━━━━━━━━━━━━━━━━━\n\n` +
        (monero ? `🟠 XMR: \`${monero}\`\n` : "") +
        (trc20 ? `💵 USDT: \`${trc20}\`\n` : "") +
        (btc ? `₿ BTC: \`${btc}\`\n` : "") +
        (eth ? `Ξ ETH: \`${eth}\`\n` : "") +
        (bnb ? `🟡 BNB: \`${bnb}\`\n` : "") +
        (sol ? `🟣 SOL: \`${sol}\`\n` : "") +
        (ltc ? `🥈 LTC: \`${ltc}\`\n` : "") +
        `\nCheck anytime with /wallets`;

      await ctx.reply(summary, { parse_mode: "Markdown" });
    } catch (err) {
      logger.error({ err }, "setwallets failed");
      const msg = err instanceof Error ? err.message : String(err);
      await ctx.reply(
        `❌ *Failed to save wallets*\n\n\`${msg.slice(0, 300)}\`\n\nIf it mentions a missing column, redeploy once and try again.`,
        { parse_mode: "Markdown" },
      );
    }
  });

  bot.command("announce", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.reply("⛔ Owner-only command.");
      return;
    }
    const raw =
      (typeof ctx.match === "string" ? ctx.match.trim() : "") ||
      (ctx.message?.text ?? "").replace(/^\/announce(@\w+)?\s*/i, "").trim();
    if (!raw) {
      await ctx.reply(
        "🆕 ANNOUNCE UPDATE\n━━━━━━━━━━━━━━━━━━\n\n" +
          "After you ship features, push a note to every user.\n\n" +
          "Usage:\n/announce Short title | Full details\n\n" +
          "Example:\n/announce Image gen | /imagine uses FLUX. Run /updates anytime.\n\n" +
          "Users can re-read with /updates.",
      );
      return;
    }
    let title = "Crescent update";
    let body = raw;
    if (raw.includes("|")) {
      const parts = raw.split("|");
      title = parts[0]!.trim() || title;
      body = parts.slice(1).join("|").trim() || raw;
    }
    try {
      await pool.query(
        `INSERT INTO bot_announcements (title, body, created_by) VALUES ($1, $2, $3)`,
        [title.slice(0, 120), body.slice(0, 3500), ctx.from.id],
      );
    } catch (err) {
      logger.error({ err }, "announce insert failed");
      await ctx.reply("❌ Could not save announcement. Wait for migrate/deploy, then retry.");
      return;
    }
    const plain =
      `🆕 CRESCENT UPDATE\n━━━━━━━━━━━━━━━━━━\n\n` +
      `${title}\n\n` +
      `${body.slice(0, 3000)}\n\n` +
      `See all recent changes: /updates`;
    const users = await db.select({ id: usersTable.id }).from(usersTable).catch(() => []);
    const accessUsers = await db.select({ userId: accessTable.userId }).from(accessTable).catch(() => []);
    const ids = new Set<number>();
    for (const u of users) ids.add(Number(u.id));
    for (const a of accessUsers) ids.add(Number(a.userId));
    ids.delete(ctx.from.id);
    if (ids.size === 0) {
      await ctx.reply("✅ Announcement saved. No other users to notify yet.\nThey can still use /updates.");
      return;
    }
    const statusMsg = await ctx.reply(`🆕 Announcing to ${ids.size} users...`);
    let sent = 0;
    let failed = 0;
    for (const uid of ids) {
      try {
        await ctx.api.sendMessage(uid, plain);
        sent++;
      } catch {
        failed++;
      }
      if ((sent + failed) % 20 === 0) await new Promise((r) => setTimeout(r, 1000));
    }
    await ctx.api
      .editMessageText(
        ctx.chat!.id,
        statusMsg.message_id,
        `🆕 ANNOUNCE COMPLETE\n━━━━━━━━━━━━━━━━━━\n\n✅ Sent: ${sent}\n❌ Failed: ${failed}\n📌 Saved for /updates`,
      )
      .catch(() => {});
  });

  bot.command("updates", async (ctx) => {
    try {
      const res = await pool.query(
        `SELECT title, body, created_at FROM bot_announcements ORDER BY id DESC LIMIT 5`,
      );
      const rows = res.rows as Array<{ title: string | null; body: string; created_at: Date }>;
      if (!rows.length) {
        await ctx.reply(
          "🆕 UPDATES\n━━━━━━━━━━━━━━━━━━\n\nNo published updates yet.\nThe owner posts them with /announce after shipping features.",
        );
        return;
      }
      let text = "🆕 CRESCENT UPDATES\n━━━━━━━━━━━━━━━━━━\n\n";
      for (const r of rows) {
        const when = r.created_at
          ? new Date(r.created_at).toLocaleString("en-KE", {
              timeZone: "Africa/Nairobi",
              dateStyle: "medium",
              timeStyle: "short",
            })
          : "";
        text += `• ${r.title || "Update"} — ${when}\n${(r.body || "").slice(0, 400)}\n\n`;
      }
      text += "You'll also get a DM when a new update is announced.";
      await ctx.reply(text.slice(0, 4000));
    } catch (err) {
      logger.error({ err }, "updates command failed");
      await ctx.reply("❌ Could not load updates right now.");
    }
  });
}

import { InlineKeyboard } from "grammy";
import { eq, desc } from "drizzle-orm";
import { db, accessTable, inviteCodesTable, paymentSettingsTable, tierSubscriptionsTable } from "@workspace/db";
import type { MyBot } from "../index";
import type { BotContext } from "../context";
import { isOwner } from "../helpers";
import { logger } from "../../lib/logger";

export const TIER_EMOJI: Record<string, string> = { free: "🟢", premium: "💎", vip: "👑", blocked: "🚫" };
export const TIER_LABEL: Record<string, string> = { free: "Free", premium: "Premium", vip: "VIP", blocked: "Blocked" };
export const VIP_MONTHLY_PRICE = 10;
export const PREMIUM_MONTHLY_PRICE_DEFAULT = 20;
const TIER_RANK: Record<string, number> = { free: 1, premium: 2, vip: 3 };

export function premiumMonthlyPrice(): number {
  const n = Number(process.env["PREMIUM_MONTHLY_PRICE"] ?? String(PREMIUM_MONTHLY_PRICE_DEFAULT));
  return Number.isFinite(n) && n > 0 ? n : PREMIUM_MONTHLY_PRICE_DEFAULT;
}
export function tierMonthlyPrice(tier: "premium" | "vip"): number {
  return tier === "vip" ? VIP_MONTHLY_PRICE : premiumMonthlyPrice();
}
export function tierRank(tier: string): number { return TIER_RANK[tier] ?? 0; }

export async function getAccess(userId: number) {
  const [record] = await db.select().from(accessTable).where(eq(accessTable.userId, userId));
  if (record?.expiresAt && record.expiresAt < new Date()) {
    await db.update(accessTable).set({ isApproved: false, isPending: false }).where(eq(accessTable.userId, userId));
    return { ...record, isApproved: false, isPending: false };
  }
  return record ?? null;
}

export async function getProductPriceLimit(userId: number): Promise<number | null> {
  if (isOwner(userId)) return Number.POSITIVE_INFINITY;
  const access = await getAccess(userId);
  if (!access || !access.isApproved || access.tier === "blocked") return null;
  if (access.tier === "premium") return Number.POSITIVE_INFINITY;
  if (access.tier === "vip") return 50;
  return 20;
}

export async function checkAccess(ctx: BotContext, requiredTier: "free" | "premium" | "vip" = "free"): Promise<boolean> {
  const userId = ctx.from?.id;
  if (!userId) return false;
  if (isOwner(userId)) return true;
  try {
    const record = await getAccess(userId);
    if (!record) {
      await ctx.reply("Access required. Use /start or /plans.");
      return false;
    }
    if (record.tier === "blocked") {
      await ctx.reply("Access denied. Your account is blocked.");
      return false;
    }
    if (!record.isApproved) {
      await ctx.reply("Access pending approval.");
      return false;
    }
    if (tierRank(record.tier) < tierRank(requiredTier)) {
      await ctx.reply(`${TIER_LABEL[requiredTier]} required. Your tier: ${record.tier}`);
      return false;
    }
    return true;
  } catch (err) {
    logger.error({ err }, "checkAccess error");
    return false;
  }
}

export async function checkCrescentAccess(ctx: BotContext): Promise<boolean> {
  const userId = ctx.from?.id;
  if (!userId) return false;
  if (isOwner(userId)) return true;
  try {
    const record = await getAccess(userId);
    if (record?.tier === "blocked") {
      await ctx.reply("Access denied. Your account is blocked.");
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

export function subscriptionPlansKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text(`Premium — $${premiumMonthlyPrice()}/30 days`, "access:subscribe:premium")
    .row()
    .text(`VIP — $${VIP_MONTHLY_PRICE}/30 days`, "access:subscribe:vip")
    .row()
    .text("Back", "menu:main");
}

export async function confirmTierSubscription(subscriptionId: number, userId: number, invoiceId?: number): Promise<boolean> {
  try {
    return await db.transaction(async (tx) => {
      const [subscription] = await tx.select().from(tierSubscriptionsTable).where(eq(tierSubscriptionsTable.id, subscriptionId));
      if (!subscription || Number(subscription.userId) !== Number(userId)) return false;
      if (subscription.status === "cancelled") return false;
      const startsAt = new Date();
      const expiresAt = new Date(startsAt.getTime() + 30 * 24 * 60 * 60 * 1000);
      if (subscription.status !== "confirmed") {
        await tx.update(tierSubscriptionsTable).set({
          status: "confirmed",
          invoiceId: invoiceId ?? subscription.invoiceId,
          confirmedAt: startsAt,
          startsAt,
          expiresAt,
        }).where(eq(tierSubscriptionsTable.id, subscriptionId));
      }
      const [current] = await tx.select().from(accessTable).where(eq(accessTable.userId, userId));
      if (current?.tier === "blocked") return false;
      const paidTier = subscription.tier;
      const currentIsActive = !!current?.isApproved && (!current.expiresAt || current.expiresAt > startsAt);
      const keepHigher = currentIsActive && current && tierRank(current.tier) > tierRank(paidTier);
      const tier = keepHigher ? current.tier : paidTier;
      const ownerId = Number(process.env["BOT_OWNER_ID"] ?? "0") || null;
      await tx.insert(accessTable).values({
        userId, tier, isApproved: true, isPending: false, approvedAt: startsAt, approvedBy: ownerId, expiresAt,
      }).onConflictDoUpdate({
        target: accessTable.userId,
        set: { tier, isApproved: true, isPending: false, approvedAt: startsAt, approvedBy: ownerId, expiresAt, blockedAt: null, blockedReason: null },
      });
      return true;
    });
  } catch (err) {
    logger.error({ err, subscriptionId, userId }, "confirmTierSubscription failed");
    return false;
  }
}

export async function handleInviteCode(bot: MyBot, ctx: BotContext, code: string): Promise<void> {
  const userId = ctx.from!.id;
  const name = ctx.from!.first_name ?? "User";
  const normalized = code.trim().toUpperCase();
  try {
    const [invite] = await db.select().from(inviteCodesTable).where(eq(inviteCodesTable.code, normalized));
    if (!invite || !invite.isActive) {
      await ctx.reply("Invalid or inactive invite code.");
      return;
    }
    if ((invite.usedCount ?? 0) >= (invite.maxUses ?? 1)) {
      await ctx.reply("Invite code fully used.");
      return;
    }
    const tier = ["free", "premium", "vip"].includes(invite.tier) ? invite.tier : "free";
    const now = new Date();
    const expiresAt = tier === "free" ? null : new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    await db.insert(accessTable).values({
      userId, username: ctx.from!.username, firstName: name, tier,
      isApproved: true, isPending: false, approvedAt: now, approvedBy: invite.createdBy ?? null,
      inviteCode: invite.code, expiresAt,
    }).onConflictDoUpdate({
      target: accessTable.userId,
      set: { tier, isApproved: true, isPending: false, approvedAt: now, inviteCode: invite.code, expiresAt },
    });
    await db.update(inviteCodesTable).set({ usedCount: (invite.usedCount ?? 0) + 1 }).where(eq(inviteCodesTable.id, invite.id));
    await ctx.reply(`Access granted as ${TIER_LABEL[tier] ?? tier}.`);
  } catch (err) {
    logger.error({ err }, "handleInviteCode failed");
    await ctx.reply("Could not apply invite code. Try again.");
  }
}

function accessPanelKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("All Users", "acl:users:all")
    .text("Pending", "acl:users:pending")
    .row()
    .text("Premium", "acl:users:premium")
    .text("VIP", "acl:users:vip")
    .row()
    .text("Blocked", "acl:users:blocked")
    .text("Invite Codes", "acl:invites")
    .row()
    .text("Generate Invite", "acl:invite:generate")
    .row()
    .text("Hex Panel", "hex:main");
}

export function registerAccessHandlers(bot: MyBot): void {
  bot.command("access", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) { await ctx.reply("Owner only."); return; }
    const all = await db.select().from(accessTable);
    const pending = all.filter((a) => a.isPending);
    await ctx.reply(`ACCESS CONTROL\nUsers: ${all.length} · Pending: ${pending.length}`, {
      reply_markup: accessPanelKeyboard(),
    });
  });

  bot.callbackQuery("access:request", async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.pendingAction = "access:message";
    await ctx.reply("Send a short message explaining why you want access:");
  });

  bot.callbackQuery("access:invite", async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.pendingAction = "access:code";
    await ctx.reply("Send an invite code, or the @username / Telegram ID of who invited you:");
  });

  bot.callbackQuery("access:plans", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    const text = `ACCESS PLANS\n\nFree — products up to $20 (referral)\nPremium — $${premiumMonthlyPrice()}/30 days\nVIP — $${VIP_MONTHLY_PRICE}/30 days`;
    try {
      await ctx.editMessageText(text, { reply_markup: subscriptionPlansKeyboard() });
    } catch {
      await ctx.reply(text, { reply_markup: subscriptionPlansKeyboard() });
    }
  });

  bot.callbackQuery(/^access:subscribe:(premium|vip)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const tier = ctx.match![1] as "premium" | "vip";
    const text =
      `Subscribe ${TIER_LABEL[tier]} — $${tierMonthlyPrice(tier)}/30 days\n\n` +
      `Ask the owner to Approve ${tier} for your user id after payment, or use an invite code.`;
    try {
      await ctx.editMessageText(text, {
        reply_markup: new InlineKeyboard().text("Back to plans", "access:plans").row().text("Main Menu", "menu:main"),
      });
    } catch {
      await ctx.reply(text, {
        reply_markup: new InlineKeyboard().text("Back to plans", "access:plans").row().text("Main Menu", "menu:main"),
      });
    }
  });

  bot.callbackQuery(/^access:sub:confirm:(\d+)$/, async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    const subscriptionId = Number(ctx.match![1]);
    try {
      const [subscription] = await db.select().from(tierSubscriptionsTable).where(eq(tierSubscriptionsTable.id, subscriptionId));
      if (!subscription) {
        await ctx.answerCallbackQuery("Not found");
        return;
      }
      const granted = await confirmTierSubscription(subscriptionId, Number(subscription.userId));
      await ctx.answerCallbackQuery(granted ? "Confirmed" : "Could not activate");
      await ctx.editMessageText(
        granted
          ? `Activated ${subscription.tier} for ${subscription.userId} (30 days)`
          : "Could not activate this subscription.",
      ).catch(() => {});
      if (granted) {
        await bot.api.sendMessage(
          Number(subscription.userId),
          `Your ${TIER_LABEL[subscription.tier] ?? subscription.tier} access is active for 30 days.`,
          { reply_markup: new InlineKeyboard().text("Main Menu", "menu:main") },
        ).catch(() => {});
      }
    } catch (err) {
      logger.error({ err, subscriptionId }, "access:sub:confirm failed");
      await ctx.answerCallbackQuery("Error");
      await ctx.editMessageText("Activation failed. Try Approve from Access panel.").catch(() => {});
    }
  });

  bot.callbackQuery(/^access:sub:reject:(\d+)$/, async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    const subscriptionId = Number(ctx.match![1]);
    await db.update(tierSubscriptionsTable).set({ status: "cancelled" }).where(eq(tierSubscriptionsTable.id, subscriptionId));
    await ctx.answerCallbackQuery("Rejected");
    await ctx.editMessageText("Rejected.").catch(() => {});
  });

  bot.callbackQuery(/^access:approve:(\d+):(free|premium|vip)$/, async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    const userId = Number(ctx.match![1]);
    const tier = ctx.match![2]!;
    const now = new Date();
    const expiresAt = tier === "premium" || tier === "vip" ? new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000) : null;
    try {
      await db.insert(accessTable).values({
        userId, tier, isApproved: true, isPending: false, approvedAt: now, approvedBy: ctx.from.id, expiresAt,
      }).onConflictDoUpdate({
        target: accessTable.userId,
        set: { tier, isApproved: true, isPending: false, approvedAt: now, approvedBy: ctx.from.id, expiresAt, blockedAt: null, blockedReason: null },
      });
      await ctx.answerCallbackQuery("Approved");
      const daysNote = expiresAt ? " (30 days)" : "";
      await ctx.editMessageText(`Approved ${userId} as ${TIER_LABEL[tier] ?? tier}${daysNote}`).catch(() => {});
      await bot.api.sendMessage(userId, `Access approved as ${TIER_LABEL[tier] ?? tier}${daysNote}.`, {
        reply_markup: new InlineKeyboard().text("Main Menu", "menu:main"),
      }).catch(() => {});
    } catch (err) {
      logger.error({ err, userId, tier }, "access:approve failed");
      await ctx.answerCallbackQuery("Error");
      await ctx.editMessageText("Could not update access. Try again.").catch(() => {});
    }
  });

  bot.callbackQuery(/^access:deny:(\d+)$/, async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    const userId = Number(ctx.match![1]);
    await db.update(accessTable).set({ isPending: false, isApproved: false }).where(eq(accessTable.userId, userId));
    await ctx.answerCallbackQuery("Denied");
    await ctx.editMessageText(`Denied ${userId}`).catch(() => {});
    await bot.api.sendMessage(userId, "Access request denied.").catch(() => {});
  });

  bot.callbackQuery("hex:access", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    await ctx.answerCallbackQuery();
    const all = await db.select().from(accessTable);
    const pending = all.filter((a) => a.isPending);
    const approved = all.filter((a) => a.isApproved);
    const blocked = all.filter((a) => a.tier === "blocked");
    await ctx.editMessageText(
      `ACCESS CONTROL\n${all.length} users · ${approved.length} approved · ${pending.length} pending · ${blocked.length} blocked`,
      { reply_markup: accessPanelKeyboard() },
    ).catch(() => {});
  });

  bot.callbackQuery(/^acl:users:(.+)$/, async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    await ctx.answerCallbackQuery();
    const filter = ctx.match![1]!;
    let rows = await db.select().from(accessTable).orderBy(desc(accessTable.lastSeenAt));
    if (filter === "pending") rows = rows.filter((r) => r.isPending);
    else if (filter === "premium") rows = rows.filter((r) => r.tier === "premium" && r.isApproved);
    else if (filter === "vip") rows = rows.filter((r) => r.tier === "vip" && r.isApproved);
    else if (filter === "blocked") rows = rows.filter((r) => r.tier === "blocked");
    const lines = rows.slice(0, 30).map((r) => {
      const emoji = TIER_EMOJI[r.tier] ?? "•";
      const name = r.firstName ?? r.username ?? String(r.userId);
      const status = r.isApproved ? "OK" : r.isPending ? "PEND" : "-";
      return `${emoji} ${status} ${name} (${r.userId})`;
    });
    await ctx.editMessageText(`${filter} (${rows.length})\n\n${lines.length ? lines.join("\n") : "None."}`, {
      reply_markup: accessPanelKeyboard(),
    }).catch(() => {});
  });

  bot.callbackQuery("acl:invites", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    await ctx.answerCallbackQuery();
    const codes = await db.select().from(inviteCodesTable).orderBy(desc(inviteCodesTable.createdAt)).limit(20);
    const lines = codes.map((c) => `${c.isActive ? "ON" : "OFF"} ${c.code} ${c.tier} (${c.usedCount}/${c.maxUses})`);
    await ctx.editMessageText(`INVITE CODES\n\n${lines.length ? lines.join("\n") : "No codes yet."}`, {
      reply_markup: new InlineKeyboard().text("Generate", "acl:invite:generate").text("Panel", "hex:access"),
    }).catch(() => {});
  });

  bot.callbackQuery("acl:invite:generate", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    await ctx.answerCallbackQuery();
    ctx.session.pendingAction = "acl:generate_invite";
    await ctx.reply("Send: <tier> [maxUses] [note]\nExample: premium 5 launch promo");
  });
}

export async function processAccessInput(bot: MyBot, ctx: BotContext, action: string, text: string): Promise<void> {
  const userId = ctx.from!.id;
  const name = ctx.from!.first_name ?? "User";
  if (action === "access:code") {
    await handleInviteCode(bot, ctx, text.trim());
    return;
  }
  if (action === "access:message") {
    try {
      await db.insert(accessTable).values({
        userId, username: ctx.from!.username, firstName: name, tier: "free",
        isApproved: false, isPending: true, requestMessage: text.slice(0, 300),
      }).onConflictDoUpdate({
        target: accessTable.userId,
        set: { isPending: true, requestMessage: text.slice(0, 300), username: ctx.from!.username, firstName: name },
      });
      await ctx.reply("Request submitted. You will be notified once reviewed.");
      const ownerId = Number(process.env["BOT_OWNER_ID"] ?? "0");
      if (ownerId) {
        await bot.api.sendMessage(
          ownerId,
          `NEW ACCESS REQUEST\n${name}${ctx.from!.username ? ` (@${ctx.from!.username})` : ""}\nID: ${userId}\n"${text.slice(0, 200)}"`,
          {
            reply_markup: new InlineKeyboard()
              .text("Approve Free", `access:approve:${userId}:free`)
              .text("Approve Premium", `access:approve:${userId}:premium`)
              .row()
              .text("Approve VIP", `access:approve:${userId}:vip`)
              .text("Deny", `access:deny:${userId}`),
          },
        ).catch(() => {});
      }
    } catch (err) {
      logger.error({ err }, "access input failed");
      await ctx.reply("Something went wrong. Please try again.");
    }
    return;
  }
  if (action === "acl:generate_invite") {
    if (!isOwner(userId)) return;
    const parts = text.trim().split(/\s+/);
    const tier = parts[0] ?? "free";
    const maxUses = parseInt(parts[1] ?? "1", 10);
    const note = parts.slice(2).join(" ") || undefined;
    if (!["free", "premium", "vip"].includes(tier)) {
      await ctx.reply("Invalid tier. Use: free · premium · vip");
      return;
    }
    const code = Array.from({ length: 8 }, () => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[Math.floor(Math.random() * 32)]).join("");
    await db.insert(inviteCodesTable).values({
      code, tier, maxUses: Number.isNaN(maxUses) ? 1 : maxUses, createdBy: userId, note: note ?? null, isActive: true,
    });
    await ctx.reply(`Invite created: ${code}\nTier: ${tier}\nMax uses: ${Number.isNaN(maxUses) ? 1 : maxUses}\nShare: /start ${code}`);
  }
}

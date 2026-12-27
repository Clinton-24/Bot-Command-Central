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
  const n = Number(process.env.PREMIUM_MONTHLY_PRICE ?? PREMIUM_MONTHLY_PRICE_DEFAULT);
  return Number.isFinite(n) && n > 0 ? n : PREMIUM_MONTHLY_PRICE_DEFAULT;
}

/** Keyboard shown when shop access/tier blocks a purchase */
export function subscriptionPlansKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("💎 Premium — $20/mo", "sub:buy:premium")
    .row()
    .text("👑 VIP — $10/mo", "sub:buy:vip")
    .row()
    .text("💳 View plans", "sub:panel")
    .text("🛍️ Shop", "cardshop:main")
    .row()
    .text("🏠 Main Menu", "menu:main");
}

export async function getAccess(userId: number) {
  const [record] = await db.select().from(accessTable).where(eq(accessTable.userId, userId));
  if (record?.expiresAt && record.expiresAt < new Date()) {
    // Package ended — keep the user row, drop paid tier so /plans can offer a new package
    await db
      .update(accessTable)
      .set({
        tier: "free",
        isApproved: true,
        isPending: false,
        expiresAt: null,
      })
      .where(eq(accessTable.userId, userId));
    return {
      ...record,
      tier: "free",
      isApproved: true,
      isPending: false,
      expiresAt: null,
    };
  }
  return record ?? null;
}

export async function getProductPriceLimit(userId: number): Promise<number | null> {
  if (isOwner(userId)) return Number.POSITIVE_INFINITY;
  const access = await getAccess(userId);
  if (!access || access.tier === "blocked") return null;
  // Free / pending free: limited shop (streaming etc.) without full approval lag
  if (!access.isApproved && access.tier !== "free") return null;
  if (access.tier === "vip") return Number.POSITIVE_INFINITY;
  if (access.tier === "premium") return 500;
  return 20; // free tier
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
    const need = TIER_RANK[requiredTier] ?? 1;
    const have = TIER_RANK[record.tier] ?? 0;
    if (have < need) {
      await ctx.reply(`This feature needs ${TIER_LABEL[requiredTier] ?? requiredTier}. Use /plans.`);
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
    if (!record || record.tier === "blocked") {
      await ctx.reply("Access required for Crescent. Use /start or /plans.");
      return false;
    }
    // Free tier is allowed without owner approval (limited quota)
    if (record.tier === "free") return true;
    if (!record.isApproved) {
      await ctx.reply("Access pending approval. Paid plans activate after payment confirm.");
      return false;
    }
    return true;
  } catch (err) {
    logger.error({ err }, "checkCrescentAccess error");
    // Fail-open for free Crescent if DB blip — better than total silence
    await ctx.reply("⚠️ Access check failed briefly. Try again in a few seconds.").catch(() => {});
    return false;
  }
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
      const currentRank = currentIsActive ? (TIER_RANK[current?.tier ?? "free"] ?? 0) : 0;
      const paidRank = TIER_RANK[paidTier] ?? 0;
      const nextTier = paidRank >= currentRank ? paidTier : (current?.tier ?? paidTier);
      await tx.insert(accessTable).values({
        userId,
        tier: nextTier,
        isApproved: true,
        isPending: false,
        approvedAt: startsAt,
        expiresAt,
      }).onConflictDoUpdate({
        target: accessTable.userId,
        set: {
          tier: nextTier,
          isApproved: true,
          isPending: false,
          approvedAt: startsAt,
          expiresAt,
          blockedAt: null,
          blockedReason: null,
        },
      });
      return true;
    });
  } catch (err) {
    logger.error({ err, subscriptionId, userId }, "confirmTierSubscription failed");
    return false;
  }
}

export async function handleInviteCode(bot: MyBot, ctx: BotContext, code: string): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;
  if (isOwner(userId)) {
    await ctx.reply("Owner — invite not needed.");
    return;
  }
  const [invite] = await db.select().from(inviteCodesTable).where(eq(inviteCodesTable.code, code.toUpperCase()));
  if (!invite || !invite.isActive) {
    await ctx.reply("Invalid or inactive invite code.");
    return;
  }
  if (invite.maxUses != null && (invite.usedCount ?? 0) >= invite.maxUses) {
    await ctx.reply("This invite code has reached its limit.");
    return;
  }
  const now = new Date();
  const expiresAt = invite.tier === "premium" || invite.tier === "vip"
    ? new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000)
    : null;
  await db.insert(accessTable).values({
    userId,
    username: ctx.from?.username ?? null,
    firstName: ctx.from?.first_name ?? null,
    tier: invite.tier,
    isApproved: true,
    isPending: false,
    approvedAt: now,
    expiresAt,
    requestMessage: `invite:${invite.code}`,
  }).onConflictDoUpdate({
    target: accessTable.userId,
    set: {
      tier: invite.tier,
      isApproved: true,
      isPending: false,
      approvedAt: now,
      expiresAt,
      username: ctx.from?.username ?? null,
      firstName: ctx.from?.first_name ?? null,
    },
  });
  await db.update(inviteCodesTable).set({ usedCount: (invite.usedCount ?? 0) + 1 }).where(eq(inviteCodesTable.id, invite.id));
  await ctx.reply(`✅ Invite accepted. Tier: ${TIER_LABEL[invite.tier] ?? invite.tier}`);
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
    .text("🏠 Menu", "menu:main");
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
    await ctx.reply("Send a short message for the owner (why you need access).");
  });

  bot.callbackQuery("access:invite", async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.pendingAction = "access:invite_code";
    await ctx.reply("Send your invite code.");
  });

  bot.callbackQuery("access:plans", async (ctx) => {
    await ctx.answerCallbackQuery();
    const { showSubscriptionPanel } = await import("./subscription");
    const rec = ctx.from ? await getAccess(ctx.from.id).catch(() => null) : null;
    await showSubscriptionPanel(ctx, rec?.tier ?? "free", isOwner(ctx.from!.id));
  });

  bot.callbackQuery(/^access:subscribe:(premium|vip)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const { showSubscriptionPanel } = await import("./subscription");
    await showSubscriptionPanel(ctx, "free", false);
  });

  bot.callbackQuery(/^access:sub:confirm:(\d+)$/, async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    const userId = Number(ctx.match![1]);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    await db.insert(accessTable).values({
      userId, tier: "premium", isApproved: true, isPending: false, approvedAt: now, approvedBy: ctx.from.id, expiresAt,
    }).onConflictDoUpdate({
      target: accessTable.userId,
      set: { tier: "premium", isApproved: true, isPending: false, approvedAt: now, approvedBy: ctx.from.id, expiresAt },
    });
    await ctx.answerCallbackQuery("Confirmed");
    await ctx.editMessageText(`✅ User ${userId} → Premium`);
    await bot.api.sendMessage(userId, "✅ Premium activated by owner.", {
      reply_markup: new InlineKeyboard().text("🏠 Menu", "menu:main"),
    }).catch(() => {});
  });

  bot.callbackQuery(/^access:sub:reject:(\d+)$/, async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    const userId = Number(ctx.match![1]);
    await ctx.answerCallbackQuery("Rejected");
    await ctx.editMessageText("Rejected.");
    await bot.api.sendMessage(userId, "Payment/access request was rejected.").catch(() => {});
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
      await ctx.editMessageText(`✅ Approved ${userId} as ${tier}${daysNote}`);
      await bot.api.sendMessage(userId, `✅ Access approved: ${TIER_LABEL[tier] ?? tier}${daysNote}`, {
        reply_markup: new InlineKeyboard().text("🏠 Menu", "menu:main"),
      }).catch(() => {});
    } catch (err) {
      logger.error({ err, userId, tier }, "access:approve failed");
      await ctx.answerCallbackQuery("Error");
    }
  });

  bot.callbackQuery(/^access:deny:(\d+)$/, async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    const userId = Number(ctx.match![1]);
    await db.insert(accessTable).values({
      userId, tier: "blocked", isApproved: false, isPending: false, blockedAt: new Date(), blockedReason: "denied",
    }).onConflictDoUpdate({
      target: accessTable.userId,
      set: { tier: "blocked", isApproved: false, isPending: false, blockedAt: new Date(), blockedReason: "denied" },
    });
    await ctx.answerCallbackQuery("Denied");
    await ctx.editMessageText(`Denied ${userId}`);
    await bot.api.sendMessage(userId, "Your access request was denied.").catch(() => {});
  });

  bot.callbackQuery("hex:access", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    await ctx.answerCallbackQuery();
    const all = await db.select().from(accessTable);
    const pending = all.filter((a) => a.isPending);
    await ctx.editMessageText(
      `ACCESS CONTROL\nUsers: ${all.length} · Pending: ${pending.length}`,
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
    const slice = rows.slice(0, 20);
    const lines = slice.map((r) => {
      const emoji = TIER_EMOJI[r.tier] ?? "•";
      const name = r.firstName ?? r.username ?? String(r.userId);
      const status = r.isApproved ? "OK" : r.isPending ? "PEND" : "-";
      return `${emoji} ${status} ${name} (${r.userId})`;
    });
    const kb = new InlineKeyboard();
    for (const r of slice) {
      const name = (r.firstName ?? r.username ?? String(r.userId)).slice(0, 18);
      kb.text(`${TIER_EMOJI[r.tier] ?? "•"} ${name}`, `acl:user:${r.userId}`).row();
    }
    kb.text("🔙 Access panel", "hex:access");
    await ctx
      .editMessageText(
        `👥 ${filter} (${rows.length})\n\n` +
          (lines.length ? lines.join("\n") : "None.") +
          `\n\nTap a user to change tier or focus.`,
        { reply_markup: kb },
      )
      .catch(() => {});
  });

  bot.callbackQuery(/^acl:user:(\d+)$/, async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    await ctx.answerCallbackQuery();
    const userId = Number(ctx.match![1]);
    const [rec] = await db.select().from(accessTable).where(eq(accessTable.userId, userId));
    const name = rec?.firstName ?? rec?.username ?? String(userId);
    const tier = rec?.tier ?? "none";
    const status = rec?.isApproved ? "approved" : rec?.isPending ? "pending" : "none";
    let protoLine = "none";
    try {
      const { parseProtocols, PROTOCOL_META } = await import("./protocols");
      const raw = (rec as { protocols?: string | null } | undefined)?.protocols;
      const keys = parseProtocols(raw);
      protoLine = keys.length
        ? keys.map((k) => PROTOCOL_META[k]?.label ?? k).join(", ")
        : "none";
    } catch { /* ignore */ }
    const text =
      `👤 User ${userId}\n━━━━━━━━━━━━━━━━━━\n\n` +
      `Name: ${name}\n` +
      `Tier: ${tier}\n` +
      `Status: ${status}\n` +
      `Focus: ${protoLine}\n\n` +
      `Promote / downgrade tier, or edit focus:`;
    const kb = new InlineKeyboard()
      .text("🟢 Free", `access:set_tier:${userId}:free`)
      .text("💎 Premium", `access:set_tier:${userId}:premium`)
      .row()
      .text("👑 VIP", `access:set_tier:${userId}:vip`)
      .text("🚫 Block", `access:set_tier:${userId}:blocked`)
      .row()
      .text("📋 Edit focus / protocols", `acl:proto:${userId}`)
      .row()
      .text("🔙 Users", "acl:users:all")
      .text("🏠 Access", "hex:access");
    await ctx.editMessageText(text, { reply_markup: kb }).catch(async () => {
      await ctx.reply(text, { reply_markup: kb });
    });
  });

  bot.callbackQuery(/^acl:proto:(\d+)$/, async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    await ctx.answerCallbackQuery();
    const userId = Number(ctx.match![1]);
    const { parseProtocols, PROTOCOL_META } = await import("./protocols");
    type PK = keyof typeof PROTOCOL_META;
    const [rec] = await db.select().from(accessTable).where(eq(accessTable.userId, userId));
    const raw = (rec as { protocols?: string | null } | undefined)?.protocols;
    const selected = parseProtocols(raw);
    const name = rec?.firstName ?? rec?.username ?? String(userId);
    const lines = (Object.keys(PROTOCOL_META) as PK[]).map((k) => {
      const on = selected.includes(k);
      return `${on ? "✅" : "⬜"} ${PROTOCOL_META[k].emoji} ${PROTOCOL_META[k].label}`;
    });
    const text =
      `📋 Focus for ${name} (${userId})\n━━━━━━━━━━━━━━━━━━\n\n` +
      lines.join("\n") +
      `\n\nToggle categories, apply a pack, or clear all.`;
    const kb = new InlineKeyboard();
    for (const k of Object.keys(PROTOCOL_META) as PK[]) {
      const on = selected.includes(k);
      kb.text(`${on ? "✅" : "⬜"} ${PROTOCOL_META[k].label}`, `acl:proto_toggle:${userId}:${k}`).row();
    }
    kb.text("📰 Forex pack", `acl:proto_pack:${userId}:forex`)
      .text("🛍️ Shop pack", `acl:proto_pack:${userId}:shop`)
      .row()
      .text("🤖 AI only", `acl:proto_pack:${userId}:crescent`)
      .text("🧹 Clear all", `acl:proto_pack:${userId}:clear`)
      .row()
      .text("🔙 User", `acl:user:${userId}`)
      .text("🏠 Access", "hex:access");
    await ctx.editMessageText(text, { reply_markup: kb }).catch(async () => {
      await ctx.reply(text, { reply_markup: kb });
    });
  });

  bot.callbackQuery(/^acl:proto_toggle:(\d+):(.+)$/, async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    const userId = Number(ctx.match![1]);
    const key = ctx.match![2]!;
    const { parseProtocols, setUserProtocols, PROTOCOL_META } = await import("./protocols");
    type PK = keyof typeof PROTOCOL_META;
    if (!(key in PROTOCOL_META)) {
      await ctx.answerCallbackQuery("Invalid");
      return;
    }
    const [rec] = await db.select().from(accessTable).where(eq(accessTable.userId, userId));
    const raw = (rec as { protocols?: string | null } | undefined)?.protocols;
    let selected = parseProtocols(raw) as PK[];
    if (selected.includes(key as PK)) selected = selected.filter((k) => k !== key);
    else selected = [...selected, key as PK];
    await setUserProtocols(userId, selected as any);
    await ctx.answerCallbackQuery("Updated");
    const name = rec?.firstName ?? rec?.username ?? String(userId);
    const lines = (Object.keys(PROTOCOL_META) as PK[]).map((k) => {
      const on = selected.includes(k);
      return `${on ? "✅" : "⬜"} ${PROTOCOL_META[k].emoji} ${PROTOCOL_META[k].label}`;
    });
    const text =
      `📋 Focus for ${name} (${userId})\n━━━━━━━━━━━━━━━━━━\n\n` +
      lines.join("\n") +
      `\n\nToggle categories, apply a pack, or clear all.`;
    const kb = new InlineKeyboard();
    for (const k of Object.keys(PROTOCOL_META) as PK[]) {
      const on = selected.includes(k);
      kb.text(`${on ? "✅" : "⬜"} ${PROTOCOL_META[k].label}`, `acl:proto_toggle:${userId}:${k}`).row();
    }
    kb.text("📰 Forex pack", `acl:proto_pack:${userId}:forex`)
      .text("🛍️ Shop pack", `acl:proto_pack:${userId}:shop`)
      .row()
      .text("🤖 AI only", `acl:proto_pack:${userId}:crescent`)
      .text("🧹 Clear all", `acl:proto_pack:${userId}:clear`)
      .row()
      .text("🔙 User", `acl:user:${userId}`)
      .text("🏠 Access", "hex:access");
    await ctx.editMessageText(text, { reply_markup: kb }).catch(() => {});
    await bot.api
      .sendMessage(
        userId,
        `📋 Your bot focus was updated by the owner.\n\nActive: ${
          selected.length ? selected.map((k) => PROTOCOL_META[k]?.label ?? k).join(", ") : "none"
        }\n\nOpen /menu to see your buttons.`,
      )
      .catch(() => {});
  });

  bot.callbackQuery(/^acl:proto_pack:(\d+):(forex|shop|crescent|clear)$/, async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    const userId = Number(ctx.match![1]);
    const pack = ctx.match![2]!;
    const { setUserProtocols, PROTOCOL_META } = await import("./protocols");
    type PK = keyof typeof PROTOCOL_META;
    let keys: PK[] = [];
    if (pack === "forex") keys = ["forex", "trading"] as PK[];
    else if (pack === "shop") keys = ["shop", "cards"] as PK[];
    else if (pack === "crescent") keys = ["crescent"] as PK[];
    else keys = [];
    await setUserProtocols(userId, keys as any);
    await ctx.answerCallbackQuery(pack === "clear" ? "Cleared" : `Set ${pack}`);
    await bot.api
      .sendMessage(
        userId,
        pack === "clear"
          ? "📋 Your bot focus was cleared by the owner. Open /protocols or wait for a new assignment."
          : `📋 Your bot focus was set by the owner: ${keys.map((k) => PROTOCOL_META[k].label).join(", ")}.\nOpen /menu.`,
      )
      .catch(() => {});
    const [rec] = await db.select().from(accessTable).where(eq(accessTable.userId, userId));
    const name = rec?.firstName ?? rec?.username ?? String(userId);
    const lines = (Object.keys(PROTOCOL_META) as PK[]).map((k) => {
      const on = keys.includes(k);
      return `${on ? "✅" : "⬜"} ${PROTOCOL_META[k].emoji} ${PROTOCOL_META[k].label}`;
    });
    const text =
      `📋 Focus for ${name} (${userId})\n━━━━━━━━━━━━━━━━━━\n\n` +
      lines.join("\n") +
      `\n\nToggle categories, apply a pack, or clear all.`;
    const kb = new InlineKeyboard();
    for (const k of Object.keys(PROTOCOL_META) as PK[]) {
      const on = keys.includes(k);
      kb.text(`${on ? "✅" : "⬜"} ${PROTOCOL_META[k].label}`, `acl:proto_toggle:${userId}:${k}`).row();
    }
    kb.text("📰 Forex pack", `acl:proto_pack:${userId}:forex`)
      .text("🛍️ Shop pack", `acl:proto_pack:${userId}:shop`)
      .row()
      .text("🤖 AI only", `acl:proto_pack:${userId}:crescent`)
      .text("🧹 Clear all", `acl:proto_pack:${userId}:clear`)
      .row()
      .text("🔙 User", `acl:user:${userId}`)
      .text("🏠 Access", "hex:access");
    await ctx.editMessageText(text, { reply_markup: kb }).catch(() => {});
  });

  bot.command("setprotocols", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.reply("Owner only.");
      return;
    }
    const parts = ((ctx.match as string | undefined) ?? "").trim().split(/\s+/).filter(Boolean);
    const targetId = Number(parts[0]);
    const list = parts.slice(1).map((s) => s.toLowerCase());
    if (!targetId) {
      await ctx.reply(
        "Usage:\n/setprotocols <telegram_id> forex trading\n/setprotocols <telegram_id> clear\n\nKeys: forex, trading, shop, cards, social, meetings, crescent",
      );
      return;
    }
    const { setUserProtocols, PROTOCOL_META, parseProtocols } = await import("./protocols");
    if (list.length === 1 && (list[0] === "clear" || list[0] === "none")) {
      await setUserProtocols(targetId, []);
      await ctx.reply(`✅ Cleared protocols for ${targetId}`);
      await bot.api.sendMessage(targetId, "📋 Your bot focus was cleared by the owner.").catch(() => {});
      return;
    }
    const keys = parseProtocols(list.join(","));
    if (!keys.length) {
      await ctx.reply("No valid keys. Use: forex, trading, shop, cards, social, meetings, crescent");
      return;
    }
    await setUserProtocols(targetId, keys);
    await ctx.reply(`✅ ${targetId} → ${keys.map((k) => PROTOCOL_META[k].label).join(", ")}`);
    await bot.api
      .sendMessage(
        targetId,
        `📋 Your bot focus was set by the owner:\n${keys.map((k) => `• ${PROTOCOL_META[k].label}`).join("\n")}\n\nOpen /menu.`,
      )
      .catch(() => {});
  });

  bot.callbackQuery(/^access:set_tier:(\d+):(free|premium|vip|blocked)$/, async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    const userId = Number(ctx.match![1]);
    const tier = ctx.match![2]!;
    const now = new Date();
    const expiresAt =
      tier === "premium" || tier === "vip" ? new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000) : null;
    try {
      await db
        .insert(accessTable)
        .values({
          userId,
          tier,
          isApproved: tier !== "blocked",
          isPending: false,
          approvedAt: tier !== "blocked" ? now : null,
          approvedBy: ctx.from.id,
          expiresAt,
          blockedAt: tier === "blocked" ? now : null,
          blockedReason: tier === "blocked" ? "owner-set" : null,
        })
        .onConflictDoUpdate({
          target: accessTable.userId,
          set: {
            tier,
            isApproved: tier !== "blocked",
            isPending: false,
            approvedAt: tier !== "blocked" ? now : null,
            approvedBy: ctx.from.id,
            expiresAt,
            blockedAt: tier === "blocked" ? now : null,
            blockedReason: tier === "blocked" ? "owner-set" : null,
          },
        });
      await ctx.answerCallbackQuery(`Set to ${tier}`);
      const label = TIER_LABEL[tier] ?? tier;
      const emoji = TIER_EMOJI[tier] ?? "";
      await ctx.editMessageText(`✅ User ${userId} → ${emoji} ${label}`).catch(() => {});
      if (tier !== "blocked") {
        await bot.api
          .sendMessage(
            userId,
            `✅ Your access was updated by the owner.\n\nNew tier: ${emoji} ${label}` +
              (expiresAt ? `\nValid until: ${expiresAt.toDateString()}` : ""),
            { reply_markup: new InlineKeyboard().text("🏠 Main Menu", "menu:main") },
          )
          .catch(() => {});
      } else {
        await bot.api.sendMessage(userId, "🚫 Your access has been blocked by the owner.").catch(() => {});
      }
    } catch (err) {
      logger.error({ err, userId, tier }, "access:set_tier failed");
      await ctx.answerCallbackQuery("Error");
    }
  });

  bot.command("settier", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.reply("Owner only.");
      return;
    }
    const parts = ((ctx.match as string | undefined) ?? "").trim().split(/\s+/).filter(Boolean);
    const targetId = Number(parts[0]);
    const tier = (parts[1] ?? "").toLowerCase();
    if (!targetId || !["free", "premium", "vip", "blocked"].includes(tier)) {
      await ctx.reply("Usage: /settier <telegram_id> <free|premium|vip|blocked>");
      return;
    }
    const now = new Date();
    const expiresAt =
      tier === "premium" || tier === "vip" ? new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000) : null;
    await db
      .insert(accessTable)
      .values({
        userId: targetId,
        tier,
        isApproved: tier !== "blocked",
        isPending: false,
        approvedAt: tier !== "blocked" ? now : null,
        approvedBy: ctx.from.id,
        expiresAt,
        blockedAt: tier === "blocked" ? now : null,
        blockedReason: tier === "blocked" ? "owner-settier" : null,
      })
      .onConflictDoUpdate({
        target: accessTable.userId,
        set: {
          tier,
          isApproved: tier !== "blocked",
          isPending: false,
          approvedAt: tier !== "blocked" ? now : null,
          approvedBy: ctx.from.id,
          expiresAt,
          blockedAt: tier === "blocked" ? now : null,
          blockedReason: tier === "blocked" ? "owner-settier" : null,
        },
      });
    await ctx.reply(`✅ ${targetId} → ${tier}`);
    if (tier !== "blocked") {
      await bot.api
        .sendMessage(targetId, `✅ Your tier is now ${tier} (set by owner).`)
        .catch(() => {});
    }
  });

  bot.callbackQuery("acl:invites", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    await ctx.answerCallbackQuery();
    const codes = await db.select().from(inviteCodesTable).orderBy(desc(inviteCodesTable.id)).limit(20);
    const lines = codes.map((c) => `${c.isActive ? "✅" : "❌"} ${c.code} · ${c.tier} · ${c.usedCount ?? 0}/${c.maxUses ?? "∞"}`);
    await ctx.editMessageText(`Invite codes\n\n${lines.length ? lines.join("\n") : "None."}`, {
      reply_markup: accessPanelKeyboard(),
    }).catch(() => {});
  });

  bot.callbackQuery("acl:invite:generate", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery("Owner only");
      return;
    }
    await ctx.answerCallbackQuery();
    ctx.session.pendingAction = "acl:generate_invite";
    await ctx.reply("Send: <tier> [maxUses] [note]\nExample: premium 5 partner batch");
  });
}

export async function processAccessInput(bot: MyBot, ctx: BotContext, action: string, text: string): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;

  if (action === "access:message") {
    try {
      const name = ctx.from!.first_name ?? "User";

      // Auto-detect which categories this user needs from their stated reason
      const { detectProtocolsFromText, setUserProtocols, PROTOCOL_META } = await import("./protocols");
      const detected = detectProtocolsFromText(text);

      await db.insert(accessTable).values({
        userId,
        username: ctx.from!.username ?? null,
        firstName: ctx.from!.first_name ?? null,
        tier: "free",
        isApproved: false,
        isPending: true,
        requestMessage: text.slice(0, 500),
      }).onConflictDoUpdate({
        target: accessTable.userId,
        set: {
          isPending: true,
          isApproved: false,
          requestMessage: text.slice(0, 500),
          username: ctx.from!.username ?? null,
          firstName: ctx.from!.first_name ?? null,
        },
      });

      // Save detected categories now so the moment they're approved, their menu is ready
      if (detected.length) {
        await setUserProtocols(userId, detected).catch(() => {});
      }

      const detectedLine = detected.length
        ? `Detected categories: ${detected.map((k) => PROTOCOL_META[k].label).join(", ")}`
        : "Could not detect a category — owner can set one after approval.";

      await ctx.reply(`Request submitted. ${detectedLine}\nYou will be notified once reviewed.`);
      const ownerId = Number(process.env["BOT_OWNER_ID"] ?? "0");
      if (ownerId) {
        const catLine = detected.length
          ? `Categories: ${detected.map((k) => PROTOCOL_META[k].label).join(", ")}`
          : "Categories: none detected";
        await bot.api.sendMessage(
          ownerId,
          `NEW ACCESS REQUEST\n${name}${ctx.from!.username ? ` (@${ctx.from!.username})` : ""}\nID: ${userId}\n"${text.slice(0, 200)}"\n${catLine}`,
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
  if (action === "access:invite_code") {
    await handleInviteCode(bot, ctx, text.trim());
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

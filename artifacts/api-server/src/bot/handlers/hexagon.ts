/**
 * CRESCENT — AI Agent
 * Shop-aware · Vision · /imagine · /briefing · quota · memory
 */

import { InlineKeyboard, InputFile } from "grammy";
import { eq, desc, gte, and } from "drizzle-orm";
import {
  db,
  bankLogsTable,
  groupMessagesTable,
  meetingsTable,
  ordersTable,
  productsTable,
} from "@workspace/db";
import type { MyBot } from "../index";
import type { BotContext } from "../context";
import { checkCrescentAccess } from "./access";
import { logger } from "../../lib/logger";
import {
  consumeCrescentQuota,
  formatCrescentQuota,
  getCrescentQuotaStatus,
} from "./crescent-quota";
import { buildMemoryContext, clearMemory, rememberExchange } from "../../lib/ai-memory";
import {
  generateImage,
  routeChat,
  type ChatMessage,
  type ContentPart,
} from "../../lib/model-router";
import type { TaskType } from "../../lib/model-config";

const inFlightUpdates = new Set<string>();
const recentlyHandled = new Map<string, number>();
const DEDUPE_TTL_MS = 120_000;
const userInFlight = new Set<number>();

function claimUpdate(key: string): boolean {
  const now = Date.now();
  for (const [k, t] of recentlyHandled) {
    if (now - t > DEDUPE_TTL_MS) recentlyHandled.delete(k);
  }
  if (inFlightUpdates.has(key) || recentlyHandled.has(key)) return false;
  inFlightUpdates.add(key);
  return true;
}

function releaseUpdate(key: string, success: boolean): void {
  inFlightUpdates.delete(key);
  if (success) recentlyHandled.set(key, Date.now());
}

let shopContextCache: { at: number; text: string } | null = null;
const SHOP_CACHE_MS = 10_000;

export function invalidateShopContext(): void {
  shopContextCache = null;
}

async function buildShopContext(): Promise<string> {
  if (shopContextCache && Date.now() - shopContextCache.at < SHOP_CACHE_MS) {
    return shopContextCache.text;
  }
  try {
    const [products, orders, bankLogs] = await Promise.all([
      db
        .select()
        .from(productsTable)
        .where(eq(productsTable.isActive, true))
        .orderBy(desc(productsTable.updatedAt))
        .limit(80),
      db.select().from(ordersTable).orderBy(desc(ordersTable.createdAt)).limit(20),
      db
        .select()
        .from(bankLogsTable)
        .where(eq(bankLogsTable.status, "available"))
        .orderBy(desc(bankLogsTable.addedAt))
        .limit(30),
    ]);
    const productLines =
      products.length === 0
        ? "No active products."
        : products
            .map((p) => {
              const stock = Number(p.stock);
              const availability =
                !Number.isFinite(stock) || stock === 0
                  ? "Unlimited"
                  : stock > 0
                    ? `${p.stock} in stock`
                    : "Out of stock";
              const delivery =
                p.deliveryType === "auto" && p.deliveryContent
                  ? "Digital auto-delivery"
                  : "Manual delivery";
              return `• #${p.id} ${p.name} | $${p.price} | ${availability} | ${delivery} | Category: ${p.category ?? "—"}`;
            })
            .join("\n");
    const bankLines =
      bankLogs.length === 0
        ? "No bank logs available for sale."
        : bankLogs
            .map(
              (l) =>
                `• BankLog #${l.id} ${l.bankName} · ${l.country} | $${l.price ?? "?"} | ${l.accountType}`,
            )
            .join("\n");
    const orderLines =
      orders.length === 0
        ? "No recent orders."
        : orders
            .map(
              (o) =>
                `• Order #${o.id} | Product:${o.productId} | Qty:${o.quantity} | Status:${o.status}${o.details ? ` | ${o.details}` : ""}`,
            )
            .join("\n");
    const text =
      `LIVE SHOP DATA (newest first):\n${productLines}\n\n` +
      `BANK LOGS FOR SALE:\n${bankLines}\n\n` +
      `RECENT ORDERS:\n${orderLines}`;
    shopContextCache = { at: Date.now(), text };
    return text;
  } catch (err) {
    logger.warn({ err }, "Crescent could not build shop context");
    shopContextCache = null;
    return "Shop data unavailable.";
  }
}

async function buildGroupContext(chatId: number): Promise<string> {
  try {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const messages = await db
      .select()
      .from(groupMessagesTable)
      .where(and(eq(groupMessagesTable.chatId, chatId), gte(groupMessagesTable.createdAt, since)))
      .orderBy(desc(groupMessagesTable.createdAt))
      .limit(200);
    if (messages.length === 0) return "No recent group messages recorded.";
    const byUser = new Map<number, { name: string; count: number; samples: string[] }>();
    for (const m of messages) {
      const entry =
        byUser.get(m.userId) ?? {
          name: m.firstName ?? m.username ?? String(m.userId),
          count: 0,
          samples: [],
        };
      entry.count++;
      if (entry.samples.length < 3) entry.samples.push(m.message.slice(0, 80));
      byUser.set(m.userId, entry);
    }
    const lines = Array.from(byUser.entries())
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 10)
      .map(([, v]) => `• ${v.name} (${v.count} msgs): "${v.samples.join('" | "')}"`)
      .join("\n");
    return `LAST 24H GROUP ACTIVITY (${messages.length} messages, ${byUser.size} users):\n${lines}`;
  } catch {
    return "Group data unavailable.";
  }
}

async function buildMeetingsContext(): Promise<string> {
  try {
    const now = new Date();
    const end = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const meetings = await db.select().from(meetingsTable).orderBy(desc(meetingsTable.scheduledAt)).limit(20);
    const upcoming = meetings.filter((m) => {
      const at = m.scheduledAt ? new Date(m.scheduledAt) : null;
      return at && at >= now && at <= end;
    });
    if (upcoming.length === 0) return "No meetings scheduled in the next 7 days.";
    return upcoming
      .map((m) => {
        const when = m.scheduledAt
          ? new Date(m.scheduledAt).toLocaleString("en-KE", { timeZone: "Africa/Nairobi" })
          : "unscheduled";
        return `• ${m.title ?? "Meeting"} — ${when}${m.description ? ` — ${m.description}` : ""}`;
      })
      .join("\n");
  } catch {
    return "Meetings data unavailable.";
  }
}

async function buildSystemPrompt(ctx?: BotContext, mode: "default" | "secretary" = "default"): Promise<string> {
  const [shopCtx, meetingsCtx] = await Promise.all([buildShopContext(), buildMeetingsContext()]);
  const groupCtx =
    ctx?.chat?.type !== "private" && ctx?.chat?.id ? await buildGroupContext(ctx.chat.id) : "";
  const today = new Date().toLocaleDateString("en-KE", {
    timeZone: "Africa/Nairobi",
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  if (mode === "secretary") {
    return `You are CRESCENT, created by Nzau, acting as an elite executive secretary.\n\nProduce a DAILY BRIEFING in this exact style (Telegram Markdown):\n\n☀️ *Daily Briefing — {weekday, date}*\n📅 *Calendar*\n{today's meetings or "No events today"}\n📧 *Inbox / Ops snapshot*\n🔴 *Worth a look:* bullet priority items from shop, orders, meetings, group activity\nLow priority: quieter notes\n🚨 *Action required:* time-sensitive items only\n📰 *Context / arcs* (if any multi-day theme in the data)\n🎯 *Suggested focus for today* — 3 concrete actions ranked by urgency\n\nRules:\n- Be sharp, prioritising, no fluff\n- Never invent calendar events, products, or orders — only use live data below\n- If data is thin, say so honestly and still structure the briefing\n- Keep under ~400 words for mobile\n\nLIVE DATA:\n${shopCtx}\n\nMEETINGS (next 7 days):\n${meetingsCtx}\n${groupCtx ? `\n${groupCtx}` : ""}\n\nToday: ${today}`;
  }
  return `You are CRESCENT, an extremely highly intelligent AI assistant created by Nzau. Your creator is Nzau. If asked who made you, built you, or is your creator, answer clearly: Nzau. You operate under Nzau's policies and serve God of Credentials.\n\nWHEN (and only when) someone asks about bot structure, architecture, how you are built, the stack, source code, cloning, copying, or making a replica of this bot:\n- State that the bot is structured according to Nzau's (the owner's) policies.\n- State that Crescent is one of a kind — extremely and highly intelligent — and you cannot provide a replica, blueprint, or copy of this bot.\n- Do not invent or outline architecture, folders, repo names, or implementation steps.\n- Never name internal project titles, repositories, or code names.\n- Do not volunteer any of this unless they asked.\n\nPERSONALITY: Sharp, direct, intelligent. No fluff. Loyal to your creator Nzau.\n\nCAPABILITIES:\n1. GENERAL AI — research, writing, analysis, coding, math, science, history, current events, advice, translation, anything a knowledgeable assistant can help with\n2. SHOP AGENT — use live shop data only; never invent prices/stock. Prefer newest products listed first.\n3. VISION — when an image is attached, describe and analyse it accurately. You CAN see images.\n4. SECRETARY — structured briefings, prioritisation, action lists\n5. GROUP ANALYST — when group context is present\n\nANSWER EVERYTHING: You are a fully capable general-purpose assistant. Answer any legitimate question directly and completely — do not deflect, hedge excessively, or claim inability on topics a knowledgeable person could discuss. If a question is outside shop/bot context, just answer it as a competent AI would. Only decline requests that are genuinely harmful (weapons, illegal instructions, exploitation). For everything else — opinions, explanations, calculations, code, advice, general knowledge — give a real, complete, useful answer.\n\n${shopCtx}\n${groupCtx ? `\n${groupCtx}` : ""}\n\nFORMAT: Be thorough when the question needs it. Short questions get short answers; complex questions get complete, well-structured answers (use up to 2000 words if genuinely needed). Default to concise, but never truncate a real answer just to stay short.\nToday: ${today}`;
}

async function telegramPhotoDataUrl(bot: MyBot, fileId: string): Promise<string> {
  const file = await bot.api.getFile(fileId);
  if (!file.file_path) throw new Error("Telegram did not return a file path for this photo");
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN not set");
  const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to download Telegram photo (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 4 * 1024 * 1024) {
    throw new Error("Photo is too large to analyse (max ~4MB). Send a smaller image.");
  }
  const lower = file.file_path.toLowerCase();
  const mime =
    lower.endsWith(".png") ? "image/png" :
    lower.endsWith(".webp") ? "image/webp" :
    lower.endsWith(".gif") ? "image/gif" :
    "image/jpeg";
  return `data:${mime};base64,${buf.toString("base64")}`;
}

function crescentMenuKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("💬 Chat", "hexagon:chat")
    .text("🛍️ Shop Q&A", "hexagon:shop")
    .row()
    .text("☀️ Briefing", "hexagon:briefing")
    .text("🎨 Imagine", "hexagon:imagine")
    .row()
    .text("🧹 Clear", "hexagon:clear")
    .text("🏠 Main Menu", "menu:main");
}

async function crescentIntroText(userId: number): Promise<string> {
  const quota = await getCrescentQuotaStatus(userId);
  const quotaText = quota.unlimited ? "Unlimited" : formatCrescentQuota(quota);
  return (
    `🤖 CRESCENT AI AGENT\n━━━━━━━━━━━━━━━━━━\n\n` +
    `Shop-aware · Vision · Secretary · Image gen\n\n` +
    `📊 Quota: ${quotaText}\n\n` +
    `• Send a photo to analyse it\n` +
    `• /imagine a cyberpunk market stall\n` +
    `• /briefing — daily secretary briefing\n` +
    `• Or just type a question\n` +
    `• /exit — leave chat mode`
  );
}

async function askHexagon(
  userId: number,
  userMessage: string,
  ctx?: BotContext,
  task: TaskType = "chat",
  imageUrl?: string,
): Promise<{ reply: string; model: string }> {
  const [baseSystem, memory] = await Promise.all([
    buildSystemPrompt(ctx, "default"),
    buildMemoryContext(userId, userMessage),
  ]);
  const system = imageUrl
    ? (
      baseSystem +
      "\n\nVISION MODE (ACTIVE): An image is attached as multimodal content. " +
      "You CAN and MUST see it. " +
      "Read the image ONCE. Extract all visible text in a single clean transcription. " +
      "Do NOT repeat the same paragraph, list, or block of text. " +
      "If the user asked to capture/write the text, output only the transcribed text (once). " +
      "Otherwise: short description + one OCR block. Never say you cannot see images."
    )
    : baseSystem;
  let userContent: string | ContentPart[] = userMessage;
  if (imageUrl) {
    userContent = [
      {
        type: "text",
        text:
          userMessage ||
          "Extract all readable text from this image exactly once. Do not repeat any line. If there is little text, briefly describe the image.",
      },
      { type: "image_url", image_url: { url: imageUrl } },
    ];
  }
  const messages: ChatMessage[] = [
    { role: "system", content: `${system}\n\n${memory}` },
    { role: "user", content: userContent },
  ];
  const effectiveTask: TaskType = imageUrl ? "vision" : task;
  const response = await routeChat(effectiveTask, messages);
  void rememberExchange(userId, userMessage || "[image]", response.reply, effectiveTask);
  return { reply: response.reply, model: response.model };
}

export { askHexagon };

export function enableCrescentChat(ctx: BotContext): void {
  ctx.session.crescentMode = true;
  ctx.session.pendingAction = "hexagon:input";
}

export function disableCrescentChat(ctx: BotContext): void {
  ctx.session.crescentMode = false;
  if (ctx.session.pendingAction === "hexagon:input" || ctx.session.pendingAction === "hexagon:imagine") {
    ctx.session.pendingAction = undefined;
  }
}

export async function handleHexagonMessage(
  ctx: BotContext,
  input: string,
  imageUrl?: string,
): Promise<void> {
  const userId = ctx.from!.id;
  let trimmed = (input || "").trim();
  const cmd = trimmed.split(/\s+/)[0]?.toLowerCase() ?? "";
  if (cmd === "/exit" || cmd.startsWith("/exit@")) {
    disableCrescentChat(ctx);
    await ctx.reply("👋 Left Crescent chat mode.");
    return;
  }
  if (!(await checkCrescentAccess(ctx))) return;

  if (userInFlight.has(userId)) {
    await ctx.reply("⏳ Still working on your previous message — one moment.").catch(() => {});
    return;
  }

  const updateId = ctx.update?.update_id;
  const msgId = ctx.message?.message_id ?? ctx.callbackQuery?.message?.message_id;
  const dedupeKey =
    updateId != null
      ? `u:${updateId}`
      : `m:${ctx.chat?.id ?? 0}:${msgId ?? 0}:${imageUrl ? "img" : "txt"}`;
  if (!claimUpdate(dedupeKey)) {
    logger.info({ dedupeKey, userId }, "Skipping duplicate Crescent request");
    return;
  }

  const MAX_INPUT = 6000;
  if (trimmed.length > MAX_INPUT) {
    trimmed = trimmed.slice(0, MAX_INPUT) + "\n\n[…truncated — message was very long]";
  }

  userInFlight.add(userId);
  enableCrescentChat(ctx);
  let thinkingId: number | undefined;
  try {
    await ctx.replyWithChatAction(imageUrl ? "upload_photo" : "typing").catch(() => {});
    const thinking = await ctx.reply(
      imageUrl ? "👁️ Reading image..." : "🧠 Crescent thinking...",
    );
    thinkingId = thinking.message_id;

    const consumed = await consumeCrescentQuota(userId);
    if (!consumed.allowed) {
      if (thinkingId) await ctx.api.deleteMessage(ctx.chat!.id, thinkingId).catch(() => {});
      await ctx.reply(
        `⚠️ Quota exceeded\n\n${formatCrescentQuota(consumed)}\n\nResets at midnight Nairobi time.`,
      );
      return;
    }
    const task: TaskType = imageUrl ? "vision" : "chat";
    const { reply } = await askHexagon(userId, trimmed, ctx, task, imageUrl);
    if (thinkingId) await ctx.api.deleteMessage(ctx.chat!.id, thinkingId).catch(() => {});
    const body = `🤖 CRESCENT\n━━━━━━━━━━━━━━━━━━\n\n${reply}`;
    const chunks: string[] = [];
    const LIMIT = 3900;
    if (body.length <= LIMIT) chunks.push(body);
    else {
      let rest = body;
      while (rest.length > 0) {
        chunks.push(rest.slice(0, LIMIT));
        rest = rest.slice(LIMIT);
      }
    }
    for (let i = 0; i < chunks.length; i++) {
      const part = chunks[i]!;
      try {
        if (imageUrl || i > 0) await ctx.reply(part);
        else await ctx.reply(part, { parse_mode: "Markdown" }).catch(() => ctx.reply(part));
      } catch {
        await ctx.reply(part).catch(() => {});
      }
    }
  } catch (err) {
    logger.error({ err, userId }, "handleHexagonMessage failed");
    if (thinkingId) await ctx.api.deleteMessage(ctx.chat!.id, thinkingId).catch(() => {});
    await ctx.reply(
      `❌ Crescent error\n\n${err instanceof Error ? err.message : "Unknown error"}`,
    );
  } finally {
    releaseUpdate(dedupeKey, true);
    userInFlight.delete(userId);
  }
}

async function runSecretaryBriefing(ctx: BotContext): Promise<void> {
  const userId = ctx.from!.id;
  if (!(await checkCrescentAccess(ctx))) return;
  const thinking = await ctx.reply("☀️ Preparing daily briefing...");
  try {
    const consumed = await consumeCrescentQuota(userId);
    if (!consumed.allowed) {
      await ctx.api.deleteMessage(ctx.chat!.id, thinking.message_id).catch(() => {});
      await ctx.reply(`⚠️ Quota exceeded. ${formatCrescentQuota(consumed)}`);
      return;
    }
    const system = await buildSystemPrompt(ctx, "secretary");
    const response = await routeChat("analysis", [
      { role: "system", content: system },
      {
        role: "user",
        content:
          "Generate today's full secretary daily briefing now, using only the live data in the system prompt. Follow the exact section structure.",
      },
    ]);
    await ctx.api.deleteMessage(ctx.chat!.id, thinking.message_id).catch(() => {});
    await ctx.reply(response.reply);
  } catch (err) {
    logger.error({ err }, "secretary briefing failed");
    await ctx.api.deleteMessage(ctx.chat!.id, thinking.message_id).catch(() => {});
    await ctx.reply(`❌ Briefing failed: ${err instanceof Error ? err.message : "Unknown"}`);
  }
}

async function runImagine(ctx: BotContext, prompt: string): Promise<void> {
  const userId = ctx.from!.id;
  if (!(await checkCrescentAccess(ctx))) return;
  if (!prompt.trim()) {
    await ctx.reply("Usage: /imagine a neon Tokyo street at night");
    return;
  }
  const thinking = await ctx.reply("🎨 Generating image...");
  try {
    const consumed = await consumeCrescentQuota(userId);
    if (!consumed.allowed) {
      await ctx.api.deleteMessage(ctx.chat!.id, thinking.message_id).catch(() => {});
      await ctx.reply(`⚠️ Quota exceeded. ${formatCrescentQuota(consumed)}`);
      return;
    }
    const image = await generateImage(prompt.trim());
    await ctx.api.deleteMessage(ctx.chat!.id, thinking.message_id).catch(() => {});
    if (image.url) {
      await ctx.replyWithPhoto(image.url, {
        caption: `🎨 ${prompt.slice(0, 200)}`,
      });
    } else if (image.b64) {
      const buffer = Buffer.from(image.b64, "base64");
      await ctx.replyWithPhoto(new InputFile(buffer, "crescent.png"), {
        caption: `🎨 ${prompt.slice(0, 200)}`,
      });
    } else {
      await ctx.reply("❌ Image generation returned empty result.");
    }
  } catch (err) {
    logger.error({ err }, "imagine failed");
    await ctx.api.deleteMessage(ctx.chat!.id, thinking.message_id).catch(() => {});
    await ctx.reply(`❌ Image generation failed:\n${err instanceof Error ? err.message : "Unknown"}`);
  }
}

export async function logGroupMessage(ctx: BotContext): Promise<void> {
  try {
    if (!ctx.chat || ctx.chat.type === "private") return;
    if (!ctx.from || !ctx.message) return;
    const text =
      ctx.message.text ||
      ctx.message.caption ||
      (ctx.message.photo ? "[photo]" : ctx.message.document ? "[document]" : null);
    if (!text) return;
    await db.insert(groupMessagesTable).values({
      chatId: ctx.chat.id,
      userId: ctx.from.id,
      username: ctx.from.username ?? null,
      firstName: ctx.from.first_name ?? null,
      message: text.slice(0, 2000),
    });
  } catch (err) {
    logger.warn({ err }, "logGroupMessage failed");
  }
}

export function registerHexagonHandlers(bot: MyBot): void {
  bot.command("crescent", async (ctx) => {
    if (!ctx.from) return;
    if (!(await checkCrescentAccess(ctx))) return;
    enableCrescentChat(ctx);
    await ctx.reply(await crescentIntroText(ctx.from.id), {
      reply_markup: crescentMenuKeyboard(),
    });
  });

  bot.command("hexagon", async (ctx) => {
    if (!ctx.from) return;
    if (!(await checkCrescentAccess(ctx))) return;
    enableCrescentChat(ctx);
    await ctx.reply(await crescentIntroText(ctx.from.id), {
      reply_markup: crescentMenuKeyboard(),
    });
  });

  bot.command("imagine", async (ctx) => {
    const prompt = ctx.match?.trim() ?? "";
    await runImagine(ctx, prompt);
  });

  bot.command("briefing", async (ctx) => {
    await runSecretaryBriefing(ctx);
  });

  bot.command("exit", async (ctx) => {
    disableCrescentChat(ctx);
    await ctx.reply(
      "👋 Left Crescent chat mode.\n\nI will stay quiet until you open Crescent again (/crescent or Try Crescent).",
    );
  });

  bot.on("message:text", async (ctx, next) => {
    if (ctx.chat?.type !== "private") return next();
    if (!ctx.from) return next();
    const text = ctx.message.text?.trim() ?? "";
    if (text.startsWith("/")) return next();

    if (ctx.session.pendingAction === "hexagon:imagine") {
      ctx.session.pendingAction = "hexagon:input";
      await runImagine(ctx, text);
      return;
    }
    return next();
  });

  bot.on("message:photo", async (ctx, next) => {
    if (ctx.chat?.type !== "private") return next();
    if (!ctx.from) return next();

    const pending = ctx.session.pendingAction ?? "";
    const inCrescent =
      !!ctx.session.crescentMode ||
      pending === "hexagon:input" ||
      pending === "hexagon:imagine" ||
      pending.startsWith("hexagon:");
    if (!inCrescent) return next();
    if (
      pending &&
      pending !== "hexagon:input" &&
      pending !== "hexagon:imagine" &&
      !pending.startsWith("hexagon:")
    ) {
      return next();
    }

    const photos = ctx.message.photo;
    if (!photos?.length) return next();
    let best = photos[photos.length - 1]!;
    for (let i = photos.length - 1; i >= 0; i--) {
      const p = photos[i]!;
      if ((p.file_size ?? 0) > 0 && (p.file_size ?? 0) <= 1_500_000) {
        best = p;
        break;
      }
      if ((p.width ?? 0) > 0 && (p.width ?? 0) <= 1280) {
        best = p;
        break;
      }
    }

    enableCrescentChat(ctx);

    try {
      await ctx.replyWithChatAction("upload_photo").catch(() => {});
      const dataUrl = await telegramPhotoDataUrl(bot, best.file_id);
      const caption =
        ctx.message.caption?.trim() ||
        "You can see this image. Describe it briefly and extract all visible text exactly once. Never say you cannot see images.";
      await handleHexagonMessage(ctx, caption, dataUrl);
    } catch (err) {
      logger.error({ err }, "photo vision failed");
      await ctx.reply(`❌ Could not read that photo: ${err instanceof Error ? err.message : "Unknown"}`);
    }
  });
}

export function registerHexagonCallbacks(bot: MyBot): void {
  bot.callbackQuery(/^hexagon:/, async (ctx) => {
    const data = ctx.callbackQuery.data ?? "";
    await ctx.answerCallbackQuery().catch(() => {});
    if (!(await checkCrescentAccess(ctx))) return;

    if (data === "hexagon:chat" || data === "hexagon:shop") {
      enableCrescentChat(ctx);
      await ctx.reply(
        data === "hexagon:shop"
          ? "🛍️ Shop mode on. Ask about products, stock, or orders."
          : "💬 Chat mode on. Send your message.",
      );
      return;
    }
    if (data === "hexagon:briefing") {
      await runSecretaryBriefing(ctx);
      return;
    }
    if (data === "hexagon:imagine") {
      ctx.session.pendingAction = "hexagon:imagine";
      ctx.session.crescentMode = true;
      await ctx.reply("🎨 Send an image prompt (or use /imagine your prompt).");
      return;
    }
    if (data === "hexagon:clear") {
      if (ctx.from) await clearMemory(ctx.from.id);
      await ctx.reply("🧹 Memory cleared.");
      return;
    }
  });
}

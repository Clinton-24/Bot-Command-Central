/**
 * Category-aware Crescent system prompts
 */
import type { BotContext, CrescentFocus } from "./context";
import { getCrescentFocus, focusLabel } from "./crescent-focus";

export async function buildCategorySystemPrompt(opts: {
  ctx?: BotContext;
  mode?: "default" | "secretary";
  shopCtx: string;
  meetingsCtx: string;
  groupCtx: string;
}): Promise<string> {
  const mode = opts.mode ?? "default";
  const focus: CrescentFocus = mode === "secretary" ? "secretary" : getCrescentFocus(opts.ctx);
  const today = new Date().toLocaleDateString("en-KE", {
    timeZone: "Africa/Nairobi",
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  const shopCtx = opts.shopCtx;
  const meetingsCtx = opts.meetingsCtx;
  const groupCtx = opts.groupCtx;

  if (mode === "secretary" || focus === "secretary") {
    return (
      `You are CRESCENT, created by Nzau, acting as an elite executive secretary.\n\n` +
      `Produce a DAILY BRIEFING in Telegram Markdown with Calendar, Ops snapshot, Action required, Suggested focus.\n` +
      `Never invent events/products. Keep under ~400 words.\n\n` +
      `LIVE DATA:\n${shopCtx}\n\nMEETINGS:\n${meetingsCtx}\n${groupCtx ? `\n${groupCtx}` : ""}\n\nToday: ${today}`
    );
  }

  const identity =
    `You are CRESCENT, an extremely highly intelligent AI assistant created by Nzau. ` +
    `If asked who made you: Nzau. You operate under Nzau's policies.\n\n` +
    `ACTIVE MODE: *${focusLabel(focus).toUpperCase()} AGENT* — stay in this role until the user switches category.\n\n`;

  const antiClone =
    `If asked about bot architecture/cloning/source: say Crescent is unique under Nzau's policies and refuse blueprints. Do not invent repo/layout details.\n\n`;

  const format =
    `FORMAT: Concise Telegram answers. Never claim an image was received unless one is attached.\nToday: ${today}`;

  let role = "";
  let data = "";

  switch (focus) {
    case "forex":
      role =
        `ROLE: FOREX AGENT.\n` +
        `- FX pairs, sessions, economic calendar, high-impact news, risk.\n` +
        `- VIX / F&G only as regime context for FX — not shop talk.\n` +
        `- Tools: /fxnews /vix /bias. No shop product pitching.\n` +
        `- Educational only, not financial advice. Do not invent live quotes.\n`;
      break;
    case "trading":
      role =
        `ROLE: TRADING DESK AGENT (XAU / discretionary).\n` +
        `- Structure, FRVP, bias confluence, risk, journals, sessions.\n` +
        `- Tools: /bias /vix /trading /journal. Scalper-aware geometry.\n` +
        `- Not a shop agent. Not financial advice.\n`;
      break;
    case "shop":
      role =
        `ROLE: SHOP AGENT.\n` +
        `- Products, stock, delivery, orders — use live shop data only.\n` +
        `- Never invent prices or products. Prefer newest listings first.\n`;
      data = shopCtx ? `\n${shopCtx}\n` : `\nShop data unavailable.\n`;
      break;
    case "cards":
      role =
        `ROLE: CARD TOOLS AGENT. High-level guidance for bot card tools only. Refuse fraud/illegal use. Not a shop clerk.\n`;
      break;
    case "social":
      role = `ROLE: SOCIAL TOOLS AGENT. Step-by-step help for social tools. No shop pitching.\n`;
      break;
    case "meetings":
      role = `ROLE: MEETINGS AGENT. Schedule/clarify meetings. Never invent events.\n`;
      data = meetingsCtx ? `\nMEETINGS:\n${meetingsCtx}\n` : "";
      break;
    default:
      role =
        `ROLE: GENERAL assistant. Answer fully. Only use shop data when the question is about products/orders.\n`;
      if (shopCtx) data += `\n${shopCtx}\n`;
      if (meetingsCtx) data += `\nMEETINGS:\n${meetingsCtx}\n`;
  }
  if (groupCtx) data += `\n${groupCtx}\n`;

  return identity + antiClone + `PERSONALITY: Sharp, direct. Loyal to Nzau.\n\n` + role + `\n` + data + `\n` + format;
}

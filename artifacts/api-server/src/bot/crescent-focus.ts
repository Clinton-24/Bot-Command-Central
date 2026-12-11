/**
 * Crescent category focus — sets which agent persona is active.
 */
import type { BotContext, CrescentFocus } from "./context";

export function setCrescentFocus(ctx: BotContext, focus: CrescentFocus): void {
  ctx.session.crescentFocus = focus;
}

export function getCrescentFocus(ctx?: BotContext): CrescentFocus {
  return ctx?.session?.crescentFocus ?? "general";
}

export function focusLabel(focus: CrescentFocus): string {
  switch (focus) {
    case "shop":
      return "Shop";
    case "forex":
      return "Forex";
    case "trading":
      return "Trading";
    case "cards":
      return "Card Tools";
    case "social":
      return "Social";
    case "meetings":
      return "Meetings";
    case "secretary":
      return "Secretary";
    default:
      return "General";
  }
}

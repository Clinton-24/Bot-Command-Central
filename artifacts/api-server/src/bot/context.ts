import type { Context, SessionFlavor } from "grammy";
import type { Bot } from "grammy";

export interface MeetingDraft {
  title?: string;
  scheduledAt?: string;
  description?: string;
  chatId?: number;
  organizerName?: string;
}

export interface HexDraft {
  editId?: number;
  name?: string;
  price?: string;
  description?: string;
  category?: string;
  deliveryType?: "manual" | "auto";
  deliveryContent?: string;
}

/** Active product area that shapes Crescent's persona */
export type CrescentFocus =
  | "general"
  | "shop"
  | "forex"
  | "trading"
  | "cards"
  | "social"
  | "meetings"
  | "secretary";

export interface SessionData {
  pendingAction?: string;
  /** When true, every plain text/photo in private chat goes to Crescent until /exit or Main Menu */
  crescentMode?: boolean;
  /** Category the user is currently in — drives Crescent agent persona */
  crescentFocus?: CrescentFocus;
  meetingDraft?: MeetingDraft;
  hexDraft?: HexDraft;
  /** @deprecated use hexDraft.editId */
  hexEditId?: number;
  disputeReply?: string;
  pendingBroadcast?: string;
}

export type BotContext = Context & SessionFlavor<SessionData>;
export type MyBot = Bot<BotContext>;

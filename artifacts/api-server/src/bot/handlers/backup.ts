/**
 * Owner-only database backup commands.
 * /backup  — run a backup now and send the file (or a download link)
 * /backups — list recent backups on the server
 */

import { InputFile } from "grammy";
import type { MyBot } from "../index";
import { isOwner } from "../helpers";
import { logger } from "../../lib/logger";
import {
  createBackup,
  listBackups,
  formatBytes,
  buildDownloadUrl,
  resolveBackupFile,
  startBackupScheduler,
} from "../../lib/db-backup";

const TELEGRAM_MAX_DOC = 45 * 1024 * 1024; // stay under 50MB limit

export function registerBackupHandlers(bot: MyBot): void {
  bot.command("backup", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.reply("⛔ Owner-only command.");
      return;
    }

    const status = await ctx.reply("💾 Creating database backup…");
    try {
      const info = await createBackup(`manual:${ctx.from.id}`);
      const size = formatBytes(info.sizeBytes);
      const when = info.createdAt.toLocaleString("en-KE", {
        timeZone: "Africa/Nairobi",
        dateStyle: "medium",
        timeStyle: "short",
      });

      let body =
        `💾 BACKUP READY\n━━━━━━━━━━━━━━━━━━\n\n` +
        `File: ${info.filename}\n` +
        `Size: ${size}\n` +
        `Time: ${when} (Nairobi)\n`;

      const url = buildDownloadUrl(info.filename);
      if (url) {
        body += `\nDownload link (tokenized):\n${url}\n`;
      }

      await ctx.api
        .editMessageText(ctx.chat!.id, status.message_id, body)
        .catch(() => ctx.reply(body));

      if (info.sizeBytes <= TELEGRAM_MAX_DOC) {
        try {
          await ctx.replyWithDocument(new InputFile(info.path, info.filename), {
            caption: `💾 ${info.filename} (${size})\nSave this file to your computer.`,
          });
        } catch (sendErr) {
          logger.warn({ err: sendErr }, "Could not send backup document via Telegram");
          await ctx.reply(
            "⚠️ Could not attach the file in Telegram (size or API limit). Use the download link above, or pull from the server backups/ folder.",
          );
        }
      } else {
        await ctx.reply(
          `⚠️ File is ${size} — too large for Telegram document upload.\n` +
            (url
              ? "Use the download link above on your computer."
              : "Set RENDER_EXTERNAL_URL or PUBLIC_BASE_URL so download links work, or copy from the server backups/ directory."),
        );
      }
    } catch (err) {
      logger.error({ err }, "/backup failed");
      await ctx.api
        .editMessageText(
          ctx.chat!.id,
          status.message_id,
          `❌ Backup failed\n${err instanceof Error ? err.message : String(err)}`,
        )
        .catch(() =>
          ctx.reply(`❌ Backup failed\n${err instanceof Error ? err.message : String(err)}`),
        );
    }
  });

  bot.command("backups", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.reply("⛔ Owner-only command.");
      return;
    }

    try {
      const list = await listBackups();
      if (list.length === 0) {
        await ctx.reply(
          "💾 No backups yet\n━━━━━━━━━━━━━━━━━━\n\nRun /backup to create one.\nDaily automatic backups also run at 03:00 Nairobi.",
        );
        return;
      }

      let text = `💾 BACKUPS (${list.length})\n━━━━━━━━━━━━━━━━━━\n\n`;
      for (const b of list.slice(0, 12)) {
        const when = b.createdAt.toLocaleString("en-KE", {
          timeZone: "Africa/Nairobi",
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        });
        text += `• ${b.filename}\n  ${formatBytes(b.sizeBytes)} — ${when}\n`;
        const url = buildDownloadUrl(b.filename);
        if (url) text += `  ${url}\n`;
        text += `\n`;
      }
      text += `Tip: /backup creates a new dump and tries to send the file here.`;
      await ctx.reply(text.slice(0, 4000));
    } catch (err) {
      logger.error({ err }, "/backups failed");
      await ctx.reply(`❌ Could not list backups\n${err instanceof Error ? err.message : String(err)}`);
    }
  });

  bot.command("getbackup", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.reply("⛔ Owner-only command.");
      return;
    }
    const name = (typeof ctx.match === "string" ? ctx.match.trim() : "") || "";
    if (!name) {
      await ctx.reply("Usage: /getbackup <filename.sql>\n\nSee /backups for names.");
      return;
    }
    const full = resolveBackupFile(name);
    if (!full) {
      await ctx.reply("❌ Invalid filename.");
      return;
    }
    try {
      const { default: fs } = await import("node:fs/promises");
      const st = await fs.stat(full);
      if (st.size > TELEGRAM_MAX_DOC) {
        const url = buildDownloadUrl(name);
        await ctx.reply(
          `⚠️ Too large for Telegram (${formatBytes(st.size)}).\n` +
            (url ? `Download:\n${url}` : "Use the server backups/ folder or set PUBLIC_BASE_URL."),
        );
        return;
      }
      await ctx.replyWithDocument(new InputFile(full, name), {
        caption: `💾 ${name} (${formatBytes(st.size)})`,
      });
    } catch (err) {
      await ctx.reply(`❌ ${err instanceof Error ? err.message : "File not found"}`);
    }
  });
}

export function startBackupJobs(bot: MyBot): void {
  startBackupScheduler(async (info) => {
    const ownerRaw = process.env.BOT_OWNER_ID || process.env.OWNER_ID;
    const ownerId = ownerRaw ? parseInt(String(ownerRaw).split(/[,\s]+/)[0]!, 10) : 0;
    if (!ownerId) return;
    try {
      const url = buildDownloadUrl(info.filename);
      await bot.api.sendMessage(
        ownerId,
        `💾 Daily backup complete\n━━━━━━━━━━━━━━━━━━\n\n` +
          `${info.filename}\n` +
          `Size: ${formatBytes(info.sizeBytes)}\n` +
          (url ? `\n${url}` : "\nRun /backup or /backups in the bot."),
      );
    } catch (err) {
      logger.warn({ err }, "Could not notify owner of daily backup");
    }
  });
}

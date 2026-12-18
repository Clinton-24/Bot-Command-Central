/**
 * Owner-only database backup commands.
 *
 * /backup          — incremental (only new data since last backup)
 * /backup full     — full baseline dump of everything
 * /backups         — list files on the configured storage path
 * /backupstatus    — show storage path + last backup times
 * /getbackup name  — re-send a file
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
  getBackupStatus,
  getBackupDir,
  type BackupMode,
} from "../../lib/db-backup";

const TELEGRAM_MAX_DOC = 45 * 1024 * 1024;

async function sendBackupResult(
  ctx: { chat?: { id: number } | undefined; api: MyBot["api"]; reply: MyBot["api"]["sendMessage"] extends never ? never : any; replyWithDocument: any },
  statusMessageId: number,
  info: Awaited<ReturnType<typeof createBackup>>,
): Promise<void> {
  const size = formatBytes(info.sizeBytes);
  const when = info.createdAt.toLocaleString("en-KE", {
    timeZone: "Africa/Nairobi",
    dateStyle: "medium",
    timeStyle: "short",
  });

  let body =
    `💾 BACKUP READY\n━━━━━━━━━━━━━━━━━━\n\n` +
    `Mode: ${info.mode === "full" ? "FULL baseline" : "INCREMENTAL (new data only)"}\n` +
    `File: ${info.filename}\n` +
    `Size: ${size}\n` +
    `Rows written: ${info.rowsDumped}\n` +
    `Tables with new data: ${info.tablesDumped}\n` +
    `Tables already up to date: ${info.tablesSkipped}\n` +
    `Storage: ${getBackupDir()}\n` +
    `Time: ${when} (Nairobi)\n`;

  if (info.empty) {
    body += `\n✅ Nothing new since the last backup — no duplicate data saved.`;
  }

  const url = buildDownloadUrl(info.filename);
  if (url) body += `\n\nDownload:\n${url}`;

  const chatId = ctx.chat!.id;
  await ctx.api.editMessageText(chatId, statusMessageId, body).catch(async () => {
    await ctx.api.sendMessage(chatId, body);
  });

  if (info.empty) return;

  if (info.sizeBytes <= TELEGRAM_MAX_DOC) {
    try {
      await ctx.replyWithDocument(new InputFile(info.path, info.filename), {
        caption: `💾 ${info.filename} (${size}) · ${info.mode}\nSave this on your computer.`,
      });
    } catch (sendErr) {
      logger.warn({ err: sendErr }, "Could not send backup document via Telegram");
      await ctx.api.sendMessage(
        chatId,
        "⚠️ Could not attach the file in Telegram. Use the download link, or copy from the server storage path.",
      );
    }
  } else {
    await ctx.api.sendMessage(
      chatId,
      `⚠️ File is ${size} — too large for Telegram.\n` +
        (url
          ? "Open the download link on your computer."
          : "Set RENDER_EXTERNAL_URL / PUBLIC_BASE_URL, or copy from BACKUP_DIR on the server."),
    );
  }
}

export function registerBackupHandlers(bot: MyBot): void {
  bot.command("backup", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.reply("⛔ Owner-only command.");
      return;
    }

    const arg = (typeof ctx.match === "string" ? ctx.match.trim() : "").toLowerCase();
    const mode: BackupMode = arg === "full" || arg === "all" ? "full" : "incremental";

    const status = await ctx.reply(
      mode === "full"
        ? "💾 Creating FULL baseline backup…"
        : "💾 Creating INCREMENTAL backup (new data only)…",
    );

    try {
      const info = await createBackup(`manual:${ctx.from.id}`, mode);
      await sendBackupResult(ctx as any, status.message_id, info);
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
      const dir = getBackupDir();
      if (list.length === 0) {
        await ctx.reply(
          `💾 No backups yet\n━━━━━━━━━━━━━━━━━━\n\nStorage: ${dir}\n\nRun /backup (incremental) or /backup full.`,
        );
        return;
      }

      let text = `💾 BACKUPS (${list.length})\nStorage: ${dir}\n━━━━━━━━━━━━━━━━━━\n\n`;
      for (const b of list.slice(0, 12)) {
        const when = b.createdAt.toLocaleString("en-KE", {
          timeZone: "Africa/Nairobi",
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        });
        text += `• [${b.mode}] ${b.filename}\n  ${formatBytes(b.sizeBytes)} — ${when}\n`;
        const url = buildDownloadUrl(b.filename);
        if (url) text += `  ${url}\n`;
        text += `\n`;
      }
      text += `Commands:\n/backup — new data only\n/backup full — everything\n/backupstatus — path + last times`;
      await ctx.reply(text.slice(0, 4000));
    } catch (err) {
      logger.error({ err }, "/backups failed");
      await ctx.reply(`❌ Could not list backups\n${err instanceof Error ? err.message : String(err)}`);
    }
  });

  bot.command("backupstatus", async (ctx) => {
    if (!ctx.from || !isOwner(ctx.from.id)) {
      await ctx.reply("⛔ Owner-only command.");
      return;
    }
    try {
      const s = await getBackupStatus();
      const fmt = (iso?: string) =>
        iso
          ? new Date(iso).toLocaleString("en-KE", {
              timeZone: "Africa/Nairobi",
              dateStyle: "medium",
              timeStyle: "short",
            })
          : "never";
      await ctx.reply(
        `💾 BACKUP STATUS\n━━━━━━━━━━━━━━━━━━\n\n` +
          `Storage path:\n${s.dir}\n\n` +
          `Last full: ${fmt(s.lastFullAt)}\n` +
          `Last incremental: ${fmt(s.lastIncrementalAt)}\n` +
          `Tables tracked: ${s.tableCount}\n\n` +
          `Set path with env BACKUP_DIR on the host.\n` +
          `/backup = only what changed since last run.`,
      );
    } catch (err) {
      await ctx.reply(`❌ ${err instanceof Error ? err.message : String(err)}`);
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
            (url ? `Download:\n${url}` : "Copy from BACKUP_DIR on the server."),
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
      if (info.empty) {
        await bot.api.sendMessage(
          ownerId,
          `💾 Daily incremental backup\n━━━━━━━━━━━━━━━━━━\n\nNothing new since last backup — skipped duplicate data.`,
        );
        return;
      }
      const url = buildDownloadUrl(info.filename);
      await bot.api.sendMessage(
        ownerId,
        `💾 Daily incremental backup\n━━━━━━━━━━━━━━━━━━\n\n` +
          `${info.filename}\n` +
          `Rows: ${info.rowsDumped} · Size: ${formatBytes(info.sizeBytes)}\n` +
          (url ? `\n${url}` : "\nRun /backup or /backups in the bot."),
      );
    } catch (err) {
      logger.warn({ err }, "Could not notify owner of daily backup");
    }
  });
}

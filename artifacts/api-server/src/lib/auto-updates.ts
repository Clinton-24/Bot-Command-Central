/**
 * Auto-summarize recent GitHub commits after deploy.
 * Owner only — customers never receive deploy/changelog spam.
 * Stores last announced SHA in bot_kv.
 */
import { pool } from "@workspace/db";
import { logger } from "./logger";
import type { MyBot } from "../bot/index";

const SETTINGS_KEY = "auto_updates_last_sha";

function ownerIdSet(): Set<number> {
  const raw = [process.env.BOT_OWNER_ID, process.env.BOT_OWNER_IDS, process.env.OWNER_ID]
    .filter(Boolean)
    .join(",");
  const s = new Set<number>();
  for (const part of raw.split(/[,\s]+/)) {
    const n = Number(part.trim());
    if (Number.isFinite(n) && n) s.add(n);
  }
  return s;
}

function repoSlug(): string {
  return (
    process.env.GITHUB_REPO?.trim() ||
    process.env.RENDER_GIT_REPO_SLUG?.trim() ||
    "Clinton-24/Bot-Command-Central"
  );
}

async function ensureBotKv(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bot_kv (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
  `);
}

async function getSetting(key: string): Promise<string | null> {
  try {
    await ensureBotKv();
    const r = await pool.query(`SELECT value FROM bot_kv WHERE key = $1 LIMIT 1`, [key]);
    return (r.rows[0]?.value as string | undefined) ?? null;
  } catch {
    return null;
  }
}

async function setSetting(key: string, value: string): Promise<void> {
  await ensureBotKv();
  await pool.query(
    `INSERT INTO bot_kv (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [key, value],
  );
}

type GhCommit = {
  sha: string;
  commit: { message: string; author?: { name?: string; date?: string } };
  html_url?: string;
};

async function fetchRecentCommits(limit = 20): Promise<GhCommit[]> {
  const repo = repoSlug();
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "Crescent-Bot-AutoUpdates",
  };
  const token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`https://api.github.com/repos/${repo}/commits?per_page=${limit}`, {
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`GitHub commits API ${res.status}`);
  }
  return (await res.json()) as GhCommit[];
}

function cleanMessage(msg: string): string {
  return msg
    .split("\n")[0]!
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function isNoiseCommit(msg: string): boolean {
  const m = msg.toLowerCase();
  return (
    m.startsWith("merge ") ||
    m.includes("placeholder") ||
    m.includes("wip") ||
    m === "update" ||
    m.startsWith("chore: bump")
  );
}

function summarizeCommits(commits: GhCommit[]): { title: string; body: string; headSha: string } {
  const headSha = commits[0]!.sha;
  const lines: string[] = [];
  for (const c of commits) {
    const msg = cleanMessage(c.commit.message);
    if (!msg || isNoiseCommit(msg)) continue;
    const short = c.sha.slice(0, 7);
    lines.push(`• ${msg} (${short})`);
  }
  if (lines.length === 0) {
    lines.push(`• Deploy ${headSha.slice(0, 7)} — maintenance / internal fixes`);
  }

  const n = lines.length;
  const title = n === 1 ? "Bot update shipped" : `${n} updates just shipped`;

  const deployHint = process.env.RENDER_EXTERNAL_URL
    ? `\nService: ${process.env.RENDER_EXTERNAL_URL.replace(/\/$/, "")}`
    : "";

  const body =
    `Here's what changed recently:\n\n` +
    lines.slice(0, 12).join("\n") +
    `\n\nTap /updates anytime for the changelog.` +
    deployHint;

  return { title, body, headSha };
}

/**
 * On startup/deploy: if there are new commits since last auto-announce,
 * summarize and notify the OWNER only (never customers).
 */
export async function runAutoUpdateAnnounce(bot: MyBot): Promise<void> {
  if (process.env.AUTO_UPDATES_DISABLED === "1" || process.env.AUTO_UPDATES_DISABLED === "true") {
    logger.info("Auto-updates disabled via AUTO_UPDATES_DISABLED");
    return;
  }

  try {
    const commits = await fetchRecentCommits(25);
    if (!commits.length) {
      logger.info("Auto-updates: no commits returned");
      return;
    }

    const head = commits[0]!.sha;
    const last = await getSetting(SETTINGS_KEY);

    if (!last) {
      await setSetting(SETTINGS_KEY, head);
      logger.info({ head: head.slice(0, 7) }, "Auto-updates: seeded last SHA (no broadcast)");
      return;
    }

    if (last === head) {
      logger.info({ head: head.slice(0, 7) }, "Auto-updates: already announced this tip");
      return;
    }

    const fresh: GhCommit[] = [];
    for (const c of commits) {
      if (c.sha === last) break;
      fresh.push(c);
    }
    if (fresh.length === 0) {
      fresh.push(commits[0]!);
    }

    const { title, body, headSha } = summarizeCommits(fresh);

    try {
      await pool.query(
        `INSERT INTO bot_announcements (title, body, created_by) VALUES ($1, $2, $3)`,
        [title.slice(0, 120), body.slice(0, 3500), 0],
      );
    } catch {
      /* announcements table optional */
    }

    const owners = ownerIdSet();
    if (owners.size === 0) {
      logger.warn("Auto-updates: no BOT_OWNER_ID configured — skip notify");
    }
    const ownerMsg =
      `🛠 OWNER UPDATE\n━━━━━━━━━━━━━━━━━━\n\n` +
      `${title}\n\n` +
      `${body}\n\n` +
      `_Internal only — customers are not notified._`;

    let sent = 0;
    let failed = 0;
    for (const uid of owners) {
      try {
        await bot.api.sendMessage(uid, ownerMsg);
        sent++;
      } catch {
        failed++;
      }
    }

    await setSetting(SETTINGS_KEY, headSha);
    logger.info(
      { head: headSha.slice(0, 7), commits: fresh.length, sent, failed },
      "Auto-updates: announced to owner only",
    );
  } catch (err) {
    logger.warn({ err }, "Auto-updates announce skipped");
  }
}

import type { Request, Response, Router } from "express";
import { Router as makeRouter } from "express";
import type { MyBot } from "../../index";
import { logger } from "../../../lib/logger";
import { validateXauAlertPayload } from "./validate";
import { formatXauAlertHtml } from "./format";

function alertChatIds(): number[] {
  const raw = [
    process.env.XAU_ALERT_CHAT_ID,
    process.env.VIX_ALERT_CHAT_ID,
    process.env.BOT_OWNER_ID,
  ]
    .filter(Boolean)
    .join(",");
  return raw
    .split(/[,\s]+/)
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n) && n !== 0);
}

function webhookSecretOk(req: Request): boolean {
  const expected = process.env.XAU_ALERT_WEBHOOK_SECRET?.trim();
  if (!expected) return true; // open if unset (dev); set secret in prod
  const got =
    (typeof req.headers["x-webhook-secret"] === "string" && req.headers["x-webhook-secret"]) ||
    (typeof req.query.secret === "string" && req.query.secret) ||
    "";
  return got === expected;
}

/**
 * POST /webhooks/xauusd-alert
 * Body: JSON 3-layer confluence payload
 */
export function createXauAlertRouter(bot: MyBot): Router {
  const router = makeRouter();

  router.post("/webhooks/xauusd-alert", async (req: Request, res: Response) => {
    try {
      if (!webhookSecretOk(req)) {
        res.status(401).json({ ok: false, error: "unauthorized" });
        return;
      }

      const result = validateXauAlertPayload(req.body);
      if (!result.ok || !result.payload) {
        logger.warn({ errors: result.errors }, "xauusd-alert invalid payload");
        res.status(400).json({ ok: false, errors: result.errors, gate_reasons: result.gate_reasons });
        return;
      }

      const html = formatXauAlertHtml(result.payload, result.gate_passed, result.gate_reasons);
      const chats = alertChatIds();
      if (!chats.length) {
        logger.warn("xauusd-alert: no XAU_ALERT_CHAT_ID / BOT_OWNER_ID configured");
        res.status(200).json({
          ok: true,
          delivered: 0,
          gate_passed: result.gate_passed,
          warning: "no chat ids configured",
          preview: html,
        });
        return;
      }

      let delivered = 0;
      for (const chatId of chats) {
        try {
          await bot.api.sendMessage(chatId, html, { parse_mode: "HTML" });
          delivered++;
        } catch (err) {
          logger.warn({ err, chatId }, "xauusd-alert send failed");
        }
      }

      logger.info(
        { gate_passed: result.gate_passed, delivered, bias: result.payload.bias },
        "xauusd-alert processed",
      );

      res.status(200).json({
        ok: true,
        delivered,
        gate_passed: result.gate_passed,
        gate_reasons: result.gate_reasons,
      });
    } catch (err) {
      logger.error({ err }, "xauusd-alert webhook error");
      res.status(500).json({ ok: false, error: "internal" });
    }
  });

  return router;
}

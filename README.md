<div align="center">

# ⬡ Bot Command Central

### The all-in-one Telegram command center

**AI · Shop · Access tiers · Forex · Owner ops — one bot, one panel.**

[![Telegram](https://img.shields.io/badge/Telegram-Bot-26A5E4?style=for-the-badge&logo=telegram&logoColor=white)](https://bot-command-central-1.onrender.com)
[![Node](https://img.shields.io/badge/Node.js-24-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Drizzle-4169E1?style=for-the-badge&logo=postgresql&logoColor=white)](https://orm.drizzle.team/)
[![grammY](https://img.shields.io/badge/Bot-grammY-009688?style=for-the-badge)](https://grammy.dev/)

**Live API** · [bot-command-central-1.onrender.com](https://bot-command-central-1.onrender.com)

---

</div>

## Why this bot?

Most Telegram bots do **one** thing. **Bot Command Central** is a full operations stack:

| Module | What users get |
|--------|----------------|
| 🤖 **Crescent AI** | Chat, vision, `/imagine`, daily briefing, quota by tier |
| 🛍️ **CardShop** | Catalog, orders, crypto / manual pay, Tor Links SKUs |
| 💳 **Access tiers** | Free · Premium · VIP · invites & owner approve |
| 📈 **Forex** | Forex Factory calendar + timed session alerts |
| 📅 **Meetings & reminders** | Schedule, list, clear — private DMs |
| 🛡️ **Owner Hex panel** | Access, products, orders, payments, kill switch |

Built for **speed**, **tier gates**, and **owner control** — not a toy demo.

---

## Feature map

```text
┌─────────────────────────────────────────────────────────┐
│                    BOT COMMAND CENTRAL                    │
├─────────────┬─────────────┬─────────────┬───────────────┤
│  Crescent   │   CardShop  │   Access    │  Owner Hex    │
│  AI agent   │   catalog   │  Free/Prem  │  approve/pay  │
│  /imagine   │   orders    │  VIP/codes  │  kill/unkill  │
├─────────────┼─────────────┼─────────────┼───────────────┤
│  Forex FF   │  Meetings   │  Reminders  │  Card tools   │
│  digests    │  schedule   │  digests    │  BIN / gen    │
└─────────────┴─────────────┴─────────────┴───────────────┘
```

### Tier model

| Tier | Badge | Highlights |
|------|-------|------------|
| **Free** | 🟢 | Entry access · capped catalog · referral path |
| **Premium** | 💎 | Full catalog · higher limits · 30-day window |
| **VIP** | 👑 | Priority tier · 30-day window |

Owner **Confirm** / **Approve** flows activate access immediately (paid = 30 days). No raw SQL in chat — errors stay in logs.

---

## Stack

<p align="center">
  <img src="https://img.shields.io/badge/grammY-Telegram-009688?logo=telegram" alt="grammy" />
  <img src="https://img.shields.io/badge/Express-5-000000?logo=express" alt="express" />
  <img src="https://img.shields.io/badge/Drizzle-ORM-C5F74F" alt="drizzle" />
  <img src="https://img.shields.io/badge/pnpm-workspaces-F69220?logo=pnpm" alt="pnpm" />
  <img src="https://img.shields.io/badge/esbuild-bundle-FFCF00" alt="esbuild" />
</p>

- **Runtime:** Node.js 24 · TypeScript 5.9 · pnpm workspaces  
- **Bot:** [grammY](https://grammy.dev/) (webhook on Render)  
- **API:** Express 5  
- **DB:** PostgreSQL + Drizzle ORM (+ optional pgvector for AI memory)  
- **AI:** YAML model router · Gemini / OpenRouter / multi-fallback image path  
- **Payments:** Manual wallets + optional CryptoBot invoices  

---

## Quick start (dev)

```bash
pnpm install
# set DATABASE_URL, TELEGRAM_BOT_TOKEN, BOT_OWNER_ID
pnpm --filter @workspace/api-server run dev
```

| Variable | Required | Purpose |
|----------|----------|---------|
| `TELEGRAM_BOT_TOKEN` | ✅ | @BotFather token |
| `BOT_OWNER_ID` | ✅ | Owner Telegram user id(s) |
| `DATABASE_URL` | ✅ | Postgres connection string |
| `PREMIUM_MONTHLY_PRICE` | optional | Premium USD / 30 days |
| `CRYPTOBOT_API_TOKEN` | optional | CryptoBot invoices |
| `OPENAI_API_KEY` / `OPENROUTER_API_KEY` / Gemini keys | optional | Crescent AI |

```bash
pnpm run typecheck
pnpm --filter @workspace/api-server run build
```

Deploy target: **Render** (or any Node host) — build `pnpm install && pnpm --filter @workspace/api-server run build`, start `node --enable-source-maps ./artifacts/api-server/dist/index.mjs`.

---

## Repo layout

```text
artifacts/api-server/     → Express + bot (handlers, migrate, AI)
lib/db/                   → Drizzle schema & client
config/models.yaml        → AI task routing
scripts/                  → ops helpers
```

Handlers live one-feature-per-file under `artifacts/api-server/src/bot/handlers/` (access, cardshop, hexagon, forex, …).

---

## Owner power tools

- `/hex` — Hex control panel  
- Access approve / deny / invite codes  
- Subscription **Confirm** / **Reject** (no SQL leakage in Telegram)  
- Soft / hard **kill** switch  
- Broadcast, stats, payments, product stock  

---

## Status

| Check | |
|-------|--|
| 🟢 Webhook + health | `GET /` · `/health` |
| 🟢 Access module | Full handlers on `main` |
| 🟢 Tier confirm | 30-day paid expiry · safe errors |
| 🟡 DB quota | Host plan must allow migrations |

---

<div align="center">

**Built for operators who want one Telegram surface for shop, AI, and control.**

⭐ Star the repo if this layout helps your next bot  
🔗 [Open repository](https://github.com/Clinton-24/Bot-Command-Central)

`Clinton-24` · Bot Command Central · 2026

</div>

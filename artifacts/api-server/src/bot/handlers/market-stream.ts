/**
 * Real-time market WebSocket layer
 *
 * - Binance combined stream: BTCUSDT mini-ticker (no API key)
 * - Optional Finnhub WS when FINNHUB_API_KEY is set (forex / metals / indices)
 * - Maintains a live quote cache consumed by the VIX monitor
 * - Emits impulse callbacks when short-window moves exceed thresholds
 *
 * Uses global WebSocket (Node 22+). No extra dependency.
 */
import { logger } from "../../lib/logger";

export type LiveQuote = {
  key: string;
  label: string;
  price: number;
  changePct24h: number | null;
  source: "binance" | "finnhub" | "rest";
  updatedAt: number;
};

export type ImpulseEvent = {
  key: string;
  label: string;
  price: number;
  movePct: number;
  windowSec: number;
  source: string;
};

type ImpulseHandler = (ev: ImpulseEvent) => void;

const liveCache = new Map<string, LiveQuote>();

/** Price anchors for short-window impulse detection */
const windowAnchor = new Map<string, { price: number; at: number }>();
const lastImpulseAt = new Map<string, number>();

let binanceWs: WebSocket | null = null;
let finnhubWs: WebSocket | null = null;
let binanceReconnect: NodeJS.Timeout | null = null;
let finnhubReconnect: NodeJS.Timeout | null = null;
let started = false;
let impulseHandler: ImpulseHandler | null = null;

// Was 3 min cooldown / 5 min window with low thresholds — fired constantly
// during ordinary volatility. Widened window, raised thresholds, much longer
// cooldown so only genuinely sharp, rare moves reach users.
const IMPULSE_COOLDOWN_MS = 2 * 3600_000; // 2 hours per symbol
const WINDOW_MS = 15 * 60_000; // 15-minute window instead of 5

const THRESHOLDS: Record<string, number> = {
  BTC: 3.5,    // % in 15 min — was 1.2% in 5 min (way too sensitive)
  GOLD: 0.9,
  SPX: 1.0,
  VIX: 8.0,
  USDJPY: 0.6,
  DXY: 0.5,
};

function scheduleReconnect(kind: "binance" | "finnhub", connect: () => void): void {
  const map = kind === "binance" ? binanceReconnect : finnhubReconnect;
  if (map) clearTimeout(map);
  const delay = 5_000 + Math.random() * 5_000;
  const t = setTimeout(connect, delay);
  if (kind === "binance") binanceReconnect = t;
  else finnhubReconnect = t;
}

function upsertLive(q: LiveQuote): void {
  liveCache.set(q.key, q);

  const now = Date.now();
  let anchor = windowAnchor.get(q.key);
  if (!anchor || now - anchor.at > WINDOW_MS) {
    windowAnchor.set(q.key, { price: q.price, at: now });
    anchor = windowAnchor.get(q.key)!;
  }

  if (anchor.price > 0) {
    const movePct = ((q.price - anchor.price) / anchor.price) * 100;
    const thr = THRESHOLDS[q.key] ?? 1.5;
    if (Math.abs(movePct) >= thr) {
      const last = lastImpulseAt.get(q.key) ?? 0;
      if (now - last >= IMPULSE_COOLDOWN_MS) {
        lastImpulseAt.set(q.key, now);
        windowAnchor.set(q.key, { price: q.price, at: now });
        impulseHandler?.({
          key: q.key,
          label: q.label,
          price: q.price,
          movePct,
          windowSec: Math.round(WINDOW_MS / 1000),
          source: q.source,
        });
      }
    }
  }
}

export function getLiveQuotes(): Record<string, LiveQuote> {
  const out: Record<string, LiveQuote> = {};
  for (const [k, v] of liveCache) out[k] = v;
  return out;
}

export function getLiveQuote(key: string): LiveQuote | undefined {
  return liveCache.get(key);
}

/** Merge live WS prices into a REST quote map (prefer fresh live < 2 min) */
export function mergeLiveIntoQuotes<
  T extends { price: number; changePct24h: number | null; symbol: string; label: string },
>(quotes: Record<string, T>): Record<string, T> {
  const now = Date.now();
  const merged = { ...quotes };
  for (const [key, live] of liveCache) {
    if (now - live.updatedAt > 120_000) continue;
    const prev = merged[key];
    merged[key] = {
      symbol: prev?.symbol ?? key,
      label: live.label,
      price: live.price,
      changePct24h: live.changePct24h ?? prev?.changePct24h ?? null,
    } as T;
  }
  return merged;
}

function connectBinance(): void {
  if (process.env.MARKET_WS_DISABLED === "1" || process.env.MARKET_WS_DISABLED === "true") {
    return;
  }
  try {
    // miniTicker is lighter than trade stream
    const url = "wss://stream.binance.com:9443/ws/btcusdt@miniTicker";
    const ws = new WebSocket(url);
    binanceWs = ws;

    ws.addEventListener("open", () => {
      logger.info({ url }, "Binance WS connected (BTCUSDT)");
    });

    ws.addEventListener("message", (ev) => {
      try {
        const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
        const msg = JSON.parse(raw) as {
          s?: string;
          c?: string; // close / last
          o?: string; // open
          h?: string;
          l?: string;
        };
        const price = Number(msg.c);
        const open = Number(msg.o);
        if (!Number.isFinite(price) || price <= 0) return;
        let changePct24h: number | null = null;
        if (Number.isFinite(open) && open > 0) {
          changePct24h = ((price - open) / open) * 100;
        }
        upsertLive({
          key: "BTC",
          label: "BTC",
          price,
          changePct24h,
          source: "binance",
          updatedAt: Date.now(),
        });
      } catch (err) {
        logger.warn({ err }, "Binance WS message parse failed");
      }
    });

    ws.addEventListener("close", () => {
      logger.warn("Binance WS closed — reconnecting");
      binanceWs = null;
      scheduleReconnect("binance", connectBinance);
    });

    ws.addEventListener("error", () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    });
  } catch (err) {
    logger.error({ err }, "Binance WS connect failed");
    scheduleReconnect("binance", connectBinance);
  }
}

/** Finnhub symbol map → our keys */
const FINNHUB_SUBS: Array<{ symbol: string; key: string; label: string }> = [
  { symbol: "OANDA:XAU_USD", key: "GOLD", label: "Gold" },
  { symbol: "OANDA:USD_JPY", key: "USDJPY", label: "USDJPY" },
  { symbol: "BINANCE:BTCUSDT", key: "BTC", label: "BTC" },
  // Indices often need different symbols on free tier — optional
];

function connectFinnhub(): void {
  const token = process.env.FINNHUB_API_KEY?.trim();
  if (!token) {
    logger.info("Finnhub WS skipped (set FINNHUB_API_KEY for gold/FX streams)");
    return;
  }
  if (process.env.MARKET_WS_DISABLED === "1" || process.env.MARKET_WS_DISABLED === "true") {
    return;
  }
  try {
    const url = `wss://ws.finnhub.io?token=${encodeURIComponent(token)}`;
    const ws = new WebSocket(url);
    finnhubWs = ws;

    ws.addEventListener("open", () => {
      logger.info("Finnhub WS connected");
      for (const s of FINNHUB_SUBS) {
        ws.send(JSON.stringify({ type: "subscribe", symbol: s.symbol }));
      }
    });

    ws.addEventListener("message", (ev) => {
      try {
        const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
        const msg = JSON.parse(raw) as {
          type?: string;
          data?: Array<{ s?: string; p?: number; t?: number }>;
        };
        if (msg.type !== "trade" || !Array.isArray(msg.data)) return;
        for (const tick of msg.data) {
          if (tick.p == null || !Number.isFinite(tick.p)) continue;
          const sub = FINNHUB_SUBS.find((x) => x.symbol === tick.s);
          if (!sub) continue;
          // Prefer Binance for BTC if both live
          if (sub.key === "BTC") {
            const existing = liveCache.get("BTC");
            if (existing?.source === "binance" && Date.now() - existing.updatedAt < 15_000) {
              continue;
            }
          }
          upsertLive({
            key: sub.key,
            label: sub.label,
            price: tick.p,
            changePct24h: liveCache.get(sub.key)?.changePct24h ?? null,
            source: "finnhub",
            updatedAt: Date.now(),
          });
        }
      } catch (err) {
        logger.warn({ err }, "Finnhub WS message parse failed");
      }
    });

    ws.addEventListener("close", () => {
      logger.warn("Finnhub WS closed — reconnecting");
      finnhubWs = null;
      scheduleReconnect("finnhub", connectFinnhub);
    });

    ws.addEventListener("error", () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    });
  } catch (err) {
    logger.error({ err }, "Finnhub WS connect failed");
    scheduleReconnect("finnhub", connectFinnhub);
  }
}

export function startMarketStreams(onImpulse?: ImpulseHandler): void {
  if (started) {
    if (onImpulse) impulseHandler = onImpulse;
    return;
  }
  started = true;
  impulseHandler = onImpulse ?? null;
  connectBinance();
  connectFinnhub();
  logger.info("Market WebSocket streams starting");
}

export function stopMarketStreams(): void {
  started = false;
  impulseHandler = null;
  if (binanceReconnect) clearTimeout(binanceReconnect);
  if (finnhubReconnect) clearTimeout(finnhubReconnect);
  try {
    binanceWs?.close();
  } catch {
    /* ignore */
  }
  try {
    finnhubWs?.close();
  } catch {
    /* ignore */
  }
  binanceWs = null;
  finnhubWs = null;
}

export function marketStreamStatus(): {
  binance: boolean;
  finnhub: boolean;
  liveKeys: string[];
} {
  return {
    binance: binanceWs != null && binanceWs.readyState === WebSocket.OPEN,
    finnhub: finnhubWs != null && finnhubWs.readyState === WebSocket.OPEN,
    liveKeys: [...liveCache.keys()],
  };
}

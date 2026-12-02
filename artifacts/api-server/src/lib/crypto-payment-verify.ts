/**
 * Automated crypto payment verification
 * - CryptoBot invoices (preferred, handled elsewhere via webhook + poll)
 * - On-chain USDT-BEP20 (BscScan) and USDT-TRC20 (TronGrid)
 * - Optional native BNB via BscScan + USD price
 */

import { logger } from "./logger";

const USDT_BEP20 = "0x55d398326f99059fF775485246999027B3197955";
const USDT_TRC20 = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";

export type VerifyHit = {
  ok: true;
  txHash: string;
  amount: number;
  asset: string;
  explorerUrl: string;
};

export type VerifyMiss = {
  ok: false;
  reason: string;
};

export type VerifyResult = VerifyHit | VerifyMiss;

function bscscanKey(): string {
  return process.env.BSCSCAN_API_KEY?.trim() || "";
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T | null> {
  try {
    const res = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(15_000),
      headers: {
        Accept: "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch (err) {
    logger.warn({ err, url: url.slice(0, 80) }, "crypto verify fetch failed");
    return null;
  }
}

async function usdPrice(coinId: "binancecoin" | "ethereum" | "bitcoin"): Promise<number | null> {
  const data = await fetchJson<Record<string, { usd?: number }>>(
    `https://api.coingecko.com/api/v3/simple/price?ids=${coinId}&vs_currencies=usd`,
  );
  const n = data?.[coinId]?.usd;
  return typeof n === "number" && n > 0 ? n : null;
}

function amountMatches(expectedUsd: number, received: number, isStablecoin: boolean): boolean {
  if (!Number.isFinite(received) || received <= 0) return false;
  if (isStablecoin) {
    const tol = Math.max(0.5, expectedUsd * 0.03);
    return Math.abs(received - expectedUsd) <= tol;
  }
  const tol = expectedUsd * 0.08;
  return Math.abs(received - expectedUsd) <= tol;
}

type BscTx = {
  hash: string;
  timeStamp: string;
  from: string;
  to: string;
  value: string;
  tokenDecimal?: string;
  contractAddress?: string;
};

async function verifyUsdtBep20(
  toAddress: string,
  expectedUsd: number,
  sinceMs: number,
  excludeTx: Set<string>,
): Promise<VerifyResult> {
  const addr = toAddress.toLowerCase();
  const key = bscscanKey();
  const qs = new URLSearchParams({
    module: "account",
    action: "tokentx",
    contractaddress: USDT_BEP20,
    address: addr,
    page: "1",
    offset: "30",
    sort: "desc",
  });
  if (key) qs.set("apikey", key);
  const data = await fetchJson<{ status: string; result?: BscTx[] | string }>(
    `https://api.bscscan.com/api?${qs.toString()}`,
  );
  if (!data || data.status !== "1" || !Array.isArray(data.result)) {
    return { ok: false, reason: "BscScan unavailable or no USDT transfers yet" };
  }
  const sinceSec = Math.floor(sinceMs / 1000) - 120;
  for (const tx of data.result) {
    if (!tx?.hash || excludeTx.has(tx.hash.toLowerCase())) continue;
    if ((tx.to || "").toLowerCase() !== addr) continue;
    const ts = parseInt(tx.timeStamp, 10) * 1000;
    if (ts < sinceSec * 1000) continue;
    const decimals = parseInt(tx.tokenDecimal || "18", 10) || 18;
    const raw = Number(tx.value);
    if (!Number.isFinite(raw)) continue;
    const amount = raw / 10 ** decimals;
    if (!amountMatches(expectedUsd, amount, true)) continue;
    return {
      ok: true,
      txHash: tx.hash,
      amount,
      asset: "USDT-BEP20",
      explorerUrl: `https://bscscan.com/tx/${tx.hash}`,
    };
  }
  return { ok: false, reason: "No matching USDT-BEP20 transfer found yet" };
}

async function verifyNativeBnb(
  toAddress: string,
  expectedUsd: number,
  sinceMs: number,
  excludeTx: Set<string>,
): Promise<VerifyResult> {
  const price = await usdPrice("binancecoin");
  if (!price) return { ok: false, reason: "Could not fetch BNB price" };
  const addr = toAddress.toLowerCase();
  const key = bscscanKey();
  const qs = new URLSearchParams({
    module: "account",
    action: "txlist",
    address: addr,
    page: "1",
    offset: "30",
    sort: "desc",
  });
  if (key) qs.set("apikey", key);
  const data = await fetchJson<{ status: string; result?: BscTx[] | string }>(
    `https://api.bscscan.com/api?${qs.toString()}`,
  );
  if (!data || data.status !== "1" || !Array.isArray(data.result)) {
    return { ok: false, reason: "BscScan unavailable or no BNB txs yet" };
  }
  const sinceSec = Math.floor(sinceMs / 1000) - 120;
  for (const tx of data.result) {
    if (!tx?.hash || excludeTx.has(tx.hash.toLowerCase())) continue;
    if ((tx.to || "").toLowerCase() !== addr) continue;
    const ts = parseInt(tx.timeStamp, 10) * 1000;
    if (ts < sinceSec * 1000) continue;
    const bnb = Number(tx.value) / 1e18;
    const usd = bnb * price;
    if (!amountMatches(expectedUsd, usd, false)) continue;
    return {
      ok: true,
      txHash: tx.hash,
      amount: bnb,
      asset: "BNB",
      explorerUrl: `https://bscscan.com/tx/${tx.hash}`,
    };
  }
  return { ok: false, reason: "No matching BNB transfer found yet" };
}

type TronTrc20 = {
  transaction_id: string;
  block_timestamp: number;
  to: string;
  from: string;
  value: string;
  token_info?: { decimals?: number; symbol?: string; address?: string };
};

async function verifyUsdtTrc20(
  toAddress: string,
  expectedUsd: number,
  sinceMs: number,
  excludeTx: Set<string>,
): Promise<VerifyResult> {
  const url =
    `https://api.trongrid.io/v1/accounts/${encodeURIComponent(toAddress)}/transactions/trc20` +
    `?only_to=true&limit=30&contract_address=${USDT_TRC20}`;
  const headers: Record<string, string> = {};
  const key = process.env.TRONGRID_API_KEY?.trim();
  if (key) headers["TRON-PRO-API-KEY"] = key;
  const data = await fetchJson<{ data?: TronTrc20[]; success?: boolean }>(url, { headers });
  const rows = data?.data;
  if (!Array.isArray(rows)) {
    return { ok: false, reason: "TronGrid unavailable or no USDT-TRC20 transfers yet" };
  }
  const since = sinceMs - 120_000;
  for (const tx of rows) {
    const hash = tx.transaction_id;
    if (!hash || excludeTx.has(hash.toLowerCase())) continue;
    if ((tx.to || "") !== toAddress) continue;
    if ((tx.block_timestamp || 0) < since) continue;
    const decimals = tx.token_info?.decimals ?? 6;
    const amount = Number(tx.value) / 10 ** decimals;
    if (!amountMatches(expectedUsd, amount, true)) continue;
    return {
      ok: true,
      txHash: hash,
      amount,
      asset: "USDT-TRC20",
      explorerUrl: `https://tronscan.org/#/transaction/${hash}`,
    };
  }
  return { ok: false, reason: "No matching USDT-TRC20 transfer found yet" };
}

export async function verifyOnChainPayment(opts: {
  coin: string;
  address: string;
  expectedUsd: number;
  sinceMs: number;
  excludeTxHashes?: string[];
}): Promise<VerifyResult> {
  const coin = (opts.coin || "").toUpperCase().replace(/\s+/g, "");
  const address = opts.address.trim();
  const exclude = new Set((opts.excludeTxHashes ?? []).map((h) => h.toLowerCase()));
  if (!address || opts.expectedUsd <= 0) {
    return { ok: false, reason: "Invalid address or amount" };
  }

  if (coin === "USDT-BEP20" || coin === "USDTBEP20" || coin === "BEP20") {
    return verifyUsdtBep20(address, opts.expectedUsd, opts.sinceMs, exclude);
  }
  if (coin === "BNB" || coin === "BNB-BEP20") {
    return verifyNativeBnb(address, opts.expectedUsd, opts.sinceMs, exclude);
  }
  if (coin === "USDT-TRC20" || coin === "USDTTRC20" || coin === "TRC20") {
    return verifyUsdtTrc20(address, opts.expectedUsd, opts.sinceMs, exclude);
  }
  if (coin.includes("BEP20") || coin === "USDT") {
    return verifyUsdtBep20(address, opts.expectedUsd, opts.sinceMs, exclude);
  }
  if (coin.includes("TRC20")) {
    return verifyUsdtTrc20(address, opts.expectedUsd, opts.sinceMs, exclude);
  }

  return {
    ok: false,
    reason: `Auto-verify not supported for ${opts.coin} yet — use CryptoBot or wait for owner confirm`,
  };
}

/**
 * Owner payment wallets — DB payment_settings + env fallbacks.
 * Manual on-chain (BNB/TRC20/BTC/ETH/XMR/LTC/SOL/TON) + CryptoBot separate.
 */
import { eq } from "drizzle-orm";
import { db, paymentSettingsTable } from "@workspace/db";
import { logger } from "../../lib/logger";

export type WalletCoin =
  | "USDT-BEP20"
  | "BNB"
  | "USDT-TRC20"
  | "BTC"
  | "ETH"
  | "XMR"
  | "LTC"
  | "SOL"
  | "TON";

export interface PaymentAddresses {
  bnb?: string;
  trc20?: string;
  btc?: string;
  eth?: string;
  xmr?: string;
  ltc?: string;
  sol?: string;
  ton?: string;
}

const ENV_MAP: Record<keyof PaymentAddresses, string[]> = {
  bnb: ["PAYMENT_BNB_ADDRESS", "BNB_ADDRESS", "BINANCE_BNB_ADDRESS"],
  trc20: ["PAYMENT_TRC20_ADDRESS", "TRC20_ADDRESS", "USDT_TRC20_ADDRESS"],
  btc: ["PAYMENT_BTC_ADDRESS", "BTC_ADDRESS"],
  eth: ["PAYMENT_ETH_ADDRESS", "ETH_ADDRESS"],
  xmr: ["PAYMENT_XMR_ADDRESS", "XMR_ADDRESS", "MONERO_ADDRESS"],
  ltc: ["PAYMENT_LTC_ADDRESS", "LTC_ADDRESS"],
  sol: ["PAYMENT_SOL_ADDRESS", "SOL_ADDRESS"],
  ton: ["PAYMENT_TON_ADDRESS", "TON_ADDRESS"],
};

function envFirst(keys: string[]): string | undefined {
  for (const k of keys) {
    const v = process.env[k]?.trim();
    if (v) return v;
  }
  return undefined;
}

export async function getPaymentAddresses(): Promise<PaymentAddresses> {
  const out: PaymentAddresses = {};
  const ownerId = parseInt(process.env.BOT_OWNER_ID ?? "0", 10);

  if (ownerId) {
    try {
      const [settings] = await db
        .select()
        .from(paymentSettingsTable)
        .where(eq(paymentSettingsTable.ownerId, ownerId));
      if (settings) {
        out.bnb = settings.bnbAddress ?? undefined;
        out.trc20 = settings.trc20Address ?? undefined;
        out.btc = settings.btcAddress ?? undefined;
        out.eth = settings.ethAddress ?? undefined;
        out.xmr = (settings as { xmrAddress?: string | null }).xmrAddress ?? undefined;
        out.ltc = (settings as { ltcAddress?: string | null }).ltcAddress ?? undefined;
        out.sol = (settings as { solAddress?: string | null }).solAddress ?? undefined;
        out.ton = (settings as { tonAddress?: string | null }).tonAddress ?? undefined;
      }
    } catch (err) {
      logger.warn({ err }, "getPaymentAddresses DB read failed — using env only");
    }
  }

  for (const [key, envs] of Object.entries(ENV_MAP) as [keyof PaymentAddresses, string[]][]) {
    if (!out[key]) out[key] = envFirst(envs);
  }
  return out;
}

export function addressForCoin(addrs: PaymentAddresses, coin: string): string {
  const c = coin.toUpperCase().replace(/\s+/g, "");
  if (c === "USDT-BEP20" || c === "USDTBEP20" || c === "BNB" || c === "BEP20") return addrs.bnb ?? "";
  if (c === "USDT-TRC20" || c === "USDTTRC20" || c === "TRC20") return addrs.trc20 ?? "";
  if (c === "BTC" || c === "BITCOIN") return addrs.btc ?? "";
  if (c === "ETH" || c === "ETHEREUM") return addrs.eth ?? "";
  if (c === "XMR" || c === "MONERO") return addrs.xmr ?? "";
  if (c === "LTC" || c === "LITECOIN") return addrs.ltc ?? "";
  if (c === "SOL" || c === "SOLANA") return addrs.sol ?? "";
  if (c === "TON") return addrs.ton ?? "";
  return "";
}

/** Coins that support automatic on-chain verification in this bot */
export function coinSupportsAutoCheck(coin: string): boolean {
  const c = coin.toUpperCase();
  return (
    c === "USDT-BEP20" ||
    c === "BNB" ||
    c === "USDT-TRC20" ||
    c.includes("BEP20") ||
    c.includes("TRC20")
  );
}

export function listConfiguredManualMethods(addrs: PaymentAddresses): { coin: WalletCoin; label: string; address: string; auto: boolean }[] {
  const rows: { coin: WalletCoin; label: string; address: string; auto: boolean }[] = [];
  if (addrs.bnb) {
    rows.push({ coin: "USDT-BEP20", label: "USDT-BEP20 (Binance Smart Chain)", address: addrs.bnb, auto: true });
    rows.push({ coin: "BNB", label: "BNB (BSC)", address: addrs.bnb, auto: true });
  }
  if (addrs.trc20) {
    rows.push({ coin: "USDT-TRC20", label: "USDT-TRC20 (Tron)", address: addrs.trc20, auto: true });
  }
  if (addrs.btc) rows.push({ coin: "BTC", label: "Bitcoin (BTC)", address: addrs.btc, auto: false });
  if (addrs.eth) rows.push({ coin: "ETH", label: "Ethereum (ETH)", address: addrs.eth, auto: false });
  if (addrs.xmr) rows.push({ coin: "XMR", label: "Monero (XMR)", address: addrs.xmr, auto: false });
  if (addrs.ltc) rows.push({ coin: "LTC", label: "Litecoin (LTC)", address: addrs.ltc, auto: false });
  if (addrs.sol) rows.push({ coin: "SOL", label: "Solana (SOL)", address: addrs.sol, auto: false });
  if (addrs.ton) rows.push({ coin: "TON", label: "Toncoin (TON)", address: addrs.ton, auto: false });
  return rows;
}

const FIELD_BY_KEY: Record<string, string> = {
  bnb: "bnbAddress",
  trc20: "trc20Address",
  btc: "btcAddress",
  eth: "ethAddress",
  xmr: "xmrAddress",
  ltc: "ltcAddress",
  sol: "solAddress",
  ton: "tonAddress",
};

export async function setPaymentWallet(
  ownerId: number,
  key: keyof PaymentAddresses,
  address: string,
): Promise<void> {
  const field = FIELD_BY_KEY[key];
  if (!field) throw new Error(`Unknown wallet key: ${key}`);
  const value = address.trim();
  const patch = { [field]: value || null, updatedAt: new Date() } as Record<string, unknown>;

  const [existing] = await db
    .select()
    .from(paymentSettingsTable)
    .where(eq(paymentSettingsTable.ownerId, ownerId));

  if (existing) {
    await db
      .update(paymentSettingsTable)
      .set(patch as any)
      .where(eq(paymentSettingsTable.ownerId, ownerId));
  } else {
    await db.insert(paymentSettingsTable).values({
      ownerId,
      ...(patch as any),
    });
  }
}

export function parseWalletKey(raw: string): keyof PaymentAddresses | null {
  const s = raw.trim().toLowerCase();
  if (["bnb", "bsc", "bep20", "usdt-bep20"].includes(s)) return "bnb";
  if (["trc20", "tron", "usdt-trc20", "usdt"].includes(s)) return "trc20";
  if (["btc", "bitcoin"].includes(s)) return "btc";
  if (["eth", "ethereum"].includes(s)) return "eth";
  if (["xmr", "monero"].includes(s)) return "xmr";
  if (["ltc", "litecoin"].includes(s)) return "ltc";
  if (["sol", "solana"].includes(s)) return "sol";
  if (["ton", "toncoin"].includes(s)) return "ton";
  return null;
}

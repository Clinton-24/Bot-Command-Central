/**
 * Black–Scholes / Black greeks (standard public formulas).
 * Used for educational risk snapshots — not a pricing feed guarantee.
 */
export type OptionType = "call" | "put";

export function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

/** Abramowitz–Stegun approximation for N(x) */
export function normCdf(x: number): number {
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const sign = x < 0 ? -1 : 1;
  const t = 1 / (1 + p * Math.abs(x));
  const y =
    1 -
    ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-x * x / 2);
  return 0.5 * (1 + sign * y);
}

export function d1d2(
  S: number,
  K: number,
  T: number,
  r: number,
  sigma: number,
  q = 0,
): { d1: number; d2: number } {
  const vol = Math.max(1e-6, sigma);
  const t = Math.max(1e-6, T);
  const d1 =
    (Math.log(S / K) + (r - q + 0.5 * vol * vol) * t) / (vol * Math.sqrt(t));
  const d2 = d1 - vol * Math.sqrt(t);
  return { d1, d2 };
}

export type Greeks = {
  price: number;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  rho: number;
};

export function bsGreeks(opts: {
  type: OptionType;
  S: number;
  K: number;
  T: number;
  r: number;
  sigma: number;
  q?: number;
}): Greeks {
  const { type, S, K, T, r, sigma, q = 0 } = opts;
  const { d1, d2 } = d1d2(S, K, T, r, sigma, q);
  const discR = Math.exp(-r * T);
  const discQ = Math.exp(-q * T);
  const pdf = normPdf(d1);

  let price: number;
  let delta: number;
  if (type === "call") {
    price = S * discQ * normCdf(d1) - K * discR * normCdf(d2);
    delta = discQ * normCdf(d1);
  } else {
    price = K * discR * normCdf(-d2) - S * discQ * normCdf(-d1);
    delta = -discQ * normCdf(-d1);
  }

  const gamma = (discQ * pdf) / (S * Math.max(1e-6, sigma) * Math.sqrt(Math.max(1e-6, T)));
  const vega = (S * discQ * pdf * Math.sqrt(Math.max(1e-6, T))) / 100;
  const thetaAnnual =
    type === "call"
      ? (-(S * discQ * pdf * sigma) / (2 * Math.sqrt(T)) -
          r * K * discR * normCdf(d2) +
          q * S * discQ * normCdf(d1))
      : (-(S * discQ * pdf * sigma) / (2 * Math.sqrt(T)) +
          r * K * discR * normCdf(-d2) -
          q * S * discQ * normCdf(-d1));
  const theta = thetaAnnual / 365;
  const rho =
    type === "call"
      ? (K * T * discR * normCdf(d2)) / 100
      : (-K * T * discR * normCdf(-d2)) / 100;

  return { price, delta, gamma, theta, vega, rho };
}

export function impliedVol(opts: {
  type: OptionType;
  S: number;
  K: number;
  T: number;
  r: number;
  marketPrice: number;
  q?: number;
}): number | null {
  const { type, S, K, T, r, marketPrice, q = 0 } = opts;
  if (!(marketPrice > 0) || !(S > 0) || !(K > 0) || !(T > 0)) return null;
  let sigma = 0.25;
  for (let i = 0; i < 40; i++) {
    const g = bsGreeks({ type, S, K, T, r, sigma, q });
    const diff = g.price - marketPrice;
    if (Math.abs(diff) < 1e-4) return sigma;
    const vegaTotal = g.vega * 100;
    if (vegaTotal < 1e-8) break;
    sigma = Math.max(0.01, Math.min(3, sigma - diff / vegaTotal));
  }
  return sigma;
}

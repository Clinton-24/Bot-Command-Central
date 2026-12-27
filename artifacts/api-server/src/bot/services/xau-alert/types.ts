export type XauSession = "LDN_SESSION" | "NY_SESSION" | "LDN_NY_OVERLAP";
export type XauBias = "LONG" | "SHORT";
export type XauTimeframe = "1M" | "5M" | "15M";
export type GexState = "POSITIVE_GAMMA" | "NEGATIVE_GAMMA";
export type GexMode = "FADE" | "EXPANSION";

export interface XauAlertPayload {
  symbol: string;
  session: XauSession;
  bias: XauBias;
  timeframe: XauTimeframe;
  timestamp_eat: string;
  layers: {
    regime: {
      gex_state: GexState;
      mode: GexMode;
      gamma_flip: number | string;
    };
    location: {
      poc: number;
      value_area: [number, number];
      golden_zone: [number, number];
      avp_anchor: number;
    };
    trigger: {
      icc_phase: string;
      smc_event: string;
      invalidation: number | string;
    };
  };
  execution: {
    entry: number;
    stop_loss: number;
    tp1: number;
    tp2: number;
    risk_pct: number;
    gate_passed: boolean;
    eval_seconds: number;
  };
  override_gate?: boolean;
}

export interface XauValidationResult {
  ok: boolean;
  payload?: XauAlertPayload;
  errors: string[];
  gate_passed: boolean;
  gate_reasons: string[];
}

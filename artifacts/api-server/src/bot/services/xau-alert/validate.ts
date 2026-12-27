import type { XauAlertPayload, XauValidationResult } from "./types";

function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function pair(v: unknown): [number, number] | null {
  if (!Array.isArray(v) || v.length < 2) return null;
  if (!isNum(v[0]) || !isNum(v[1])) return null;
  return [v[0], v[1]];
}

/**
 * Validate 3-layer XAUUSD confluence alert JSON and apply hard gate rules.
 */
export function validateXauAlertPayload(raw: unknown): XauValidationResult {
  const errors: string[] = [];
  const gate_reasons: string[] = [];
  if (!raw || typeof raw !== "object") {
    return { ok: false, errors: ["payload must be an object"], gate_passed: false, gate_reasons: ["invalid_payload"] };
  }
  const o = raw as Record<string, unknown>;

  const symbol = String(o.symbol ?? "").toUpperCase();
  if (!symbol) errors.push("symbol required");

  const session = String(o.session ?? "");
  if (!["LDN_SESSION", "NY_SESSION", "LDN_NY_OVERLAP"].includes(session)) {
    errors.push("session must be LDN_SESSION | NY_SESSION | LDN_NY_OVERLAP");
  }

  const bias = String(o.bias ?? "").toUpperCase();
  if (bias !== "LONG" && bias !== "SHORT") errors.push("bias must be LONG | SHORT");

  const timeframe = String(o.timeframe ?? "");
  if (!["1M", "5M", "15M"].includes(timeframe)) errors.push("timeframe must be 1M | 5M | 15M");

  const timestamp_eat = String(o.timestamp_eat ?? "");
  if (!timestamp_eat) errors.push("timestamp_eat required (ISO +03:00)");

  const layers = o.layers as Record<string, unknown> | undefined;
  if (!layers || typeof layers !== "object") errors.push("layers required");

  const regime = layers?.regime as Record<string, unknown> | undefined;
  const location = layers?.location as Record<string, unknown> | undefined;
  const trigger = layers?.trigger as Record<string, unknown> | undefined;
  const execution = o.execution as Record<string, unknown> | undefined;

  if (!regime) errors.push("layers.regime required");
  if (!location) errors.push("layers.location required");
  if (!trigger) errors.push("layers.trigger required");
  if (!execution) errors.push("execution required");

  const gex_state = String(regime?.gex_state ?? "");
  if (gex_state !== "POSITIVE_GAMMA" && gex_state !== "NEGATIVE_GAMMA") {
    errors.push("layers.regime.gex_state invalid");
  }
  const mode = String(regime?.mode ?? "");
  if (mode !== "FADE" && mode !== "EXPANSION") errors.push("layers.regime.mode invalid");

  const va = pair(location?.value_area);
  const gz = pair(location?.golden_zone);
  if (!isNum(location?.poc)) errors.push("layers.location.poc required number");
  if (!va) errors.push("layers.location.value_area [low, high] required");
  if (!gz) errors.push("layers.location.golden_zone [low, high] required");
  if (!isNum(location?.avp_anchor)) errors.push("layers.location.avp_anchor required number");

  if (!String(trigger?.icc_phase ?? "")) errors.push("layers.trigger.icc_phase required");
  if (!String(trigger?.smc_event ?? "")) errors.push("layers.trigger.smc_event required");
  if (trigger?.invalidation === undefined || trigger?.invalidation === null) {
    errors.push("layers.trigger.invalidation required");
  }

  for (const k of ["entry", "stop_loss", "tp1", "tp2", "risk_pct", "eval_seconds"] as const) {
    if (!isNum(execution?.[k])) errors.push(`execution.${k} required number`);
  }

  const override_gate = o.override_gate === true;
  let gate_passed = execution?.gate_passed === true;

  // Hard gate: eval time
  const evalSec = isNum(execution?.eval_seconds) ? execution!.eval_seconds as number : 999;
  if (evalSec > 15) {
    gate_passed = false;
    gate_reasons.push("eval_seconds>15");
  }

  // Hard gate: GEX vs bias conflict
  // POSITIVE_GAMMA + EXPANSION breakout bias is treated as conflict unless override
  if (gex_state === "POSITIVE_GAMMA" && mode === "EXPANSION" && !override_gate) {
    gate_passed = false;
    gate_reasons.push("POSITIVE_GAMMA+EXPANSION conflict (need override_gate)");
  }
  // POSITIVE_GAMMA typically fades breakouts — LONG expansion into positive gamma is conflict
  if (gex_state === "POSITIVE_GAMMA" && bias === "LONG" && mode === "EXPANSION" && !override_gate) {
    gate_passed = false;
    if (!gate_reasons.includes("POSITIVE_GAMMA+EXPANSION conflict (need override_gate)")) {
      gate_reasons.push("POSITIVE_GAMMA with LONG expansion bias");
    }
  }
  // NEGATIVE_GAMMA + FADE with trend-following bias soft-flag
  if (gex_state === "NEGATIVE_GAMMA" && mode === "FADE" && bias === "SHORT" && !override_gate) {
    // allow but note — not hard fail
  }

  if (errors.length) {
    return { ok: false, errors, gate_passed: false, gate_reasons: [...gate_reasons, "schema_errors"] };
  }

  const payload: XauAlertPayload = {
    symbol,
    session: session as XauAlertPayload["session"],
    bias: bias as XauAlertPayload["bias"],
    timeframe: timeframe as XauAlertPayload["timeframe"],
    timestamp_eat,
    layers: {
      regime: {
        gex_state: gex_state as XauAlertPayload["layers"]["regime"]["gex_state"],
        mode: mode as XauAlertPayload["layers"]["regime"]["mode"],
        gamma_flip: regime!.gamma_flip as number | string,
      },
      location: {
        poc: location!.poc as number,
        value_area: va!,
        golden_zone: gz!,
        avp_anchor: location!.avp_anchor as number,
      },
      trigger: {
        icc_phase: String(trigger!.icc_phase),
        smc_event: String(trigger!.smc_event),
        invalidation: trigger!.invalidation as number | string,
      },
    },
    execution: {
      entry: execution!.entry as number,
      stop_loss: execution!.stop_loss as number,
      tp1: execution!.tp1 as number,
      tp2: execution!.tp2 as number,
      risk_pct: execution!.risk_pct as number,
      gate_passed,
      eval_seconds: evalSec,
    },
    override_gate,
  };

  // Force flag on payload
  payload.execution.gate_passed = gate_passed;

  return { ok: true, payload, errors: [], gate_passed, gate_reasons };
}

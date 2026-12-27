import type { XauAlertPayload } from "./types";

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function n(v: number | string): string {
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : v.toFixed(2);
  return esc(String(v));
}

/**
 * Telegram HTML formatter — levels in <pre> so brackets never break parse_mode.
 */
export function formatXauAlertHtml(
  payload: XauAlertPayload,
  gate_passed: boolean,
  gate_reasons: string[] = [],
): string {
  const gate = gate_passed ? "✅ PASS" : "⏭ SKIP";
  const reasons =
    !gate_passed && gate_reasons.length
      ? `\nGate notes: ${esc(gate_reasons.join("; "))}`
      : "";

  const levels = [
    `POC ${n(payload.layers.location.poc)}`,
    `VA  [${n(payload.layers.location.value_area[0])}, ${n(payload.layers.location.value_area[1])}]`,
    `GZ  [${n(payload.layers.location.golden_zone[0])}, ${n(payload.layers.location.golden_zone[1])}]`,
    `AVP ${n(payload.layers.location.avp_anchor)}`,
    `Flip ${n(payload.layers.regime.gamma_flip)}`,
    `Inv  ${n(payload.layers.trigger.invalidation)}`,
    `Entry ${n(payload.execution.entry)}  SL ${n(payload.execution.stop_loss)}`,
    `TP1 ${n(payload.execution.tp1)}  TP2 ${n(payload.execution.tp2)}`,
    `Risk ${n(payload.execution.risk_pct)}%  Eval ${n(payload.execution.eval_seconds)}s`,
  ].join("\n");

  return (
    `<b>XAUUSD Confluence</b> · ${gate}\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `<b>Session</b> ${esc(payload.session)}\n` +
    `<b>Bias</b> ${esc(payload.bias)} · <b>TF</b> ${esc(payload.timeframe)}\n` +
    `<b>EAT</b> ${esc(payload.timestamp_eat)}\n` +
    `<b>GEX</b> ${esc(payload.layers.regime.gex_state)} / ${esc(payload.layers.regime.mode)}\n` +
    `<b>Trigger</b> ICC ${esc(payload.layers.trigger.icc_phase)} · SMC ${esc(payload.layers.trigger.smc_event)}\n` +
    `<pre>${levels}</pre>` +
    reasons
  );
}

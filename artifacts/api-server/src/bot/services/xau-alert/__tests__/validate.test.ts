import { validateXauAlertPayload } from "../validate";
import { formatXauAlertHtml } from "../format";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

const valid = {
  symbol: "XAUUSD",
  session: "LDN_NY_OVERLAP",
  bias: "SHORT",
  timeframe: "5M",
  timestamp_eat: "2026-12-27T10:00:00+03:00",
  layers: {
    regime: { gex_state: "NEGATIVE_GAMMA", mode: "EXPANSION", gamma_flip: 2640.5 },
    location: {
      poc: 2655.2,
      value_area: [2648.0, 2662.0],
      golden_zone: [2650.0, 2654.0],
      avp_anchor: 2653.1,
    },
    trigger: { icc_phase: "C", smc_event: "BOS", invalidation: 2665.0 },
  },
  execution: {
    entry: 2652.0,
    stop_loss: 2664.0,
    tp1: 2640.0,
    tp2: 2630.0,
    risk_pct: 0.5,
    gate_passed: true,
    eval_seconds: 8,
  },
};

const ok = validateXauAlertPayload(valid);
assert(ok.ok && ok.gate_passed, "valid payload should pass");

const conflict = validateXauAlertPayload({
  ...valid,
  bias: "LONG",
  layers: {
    ...valid.layers,
    regime: { gex_state: "POSITIVE_GAMMA", mode: "EXPANSION", gamma_flip: 1 },
  },
  execution: { ...valid.execution, gate_passed: true, eval_seconds: 5 },
});
assert(conflict.ok && !conflict.gate_passed, "POSITIVE_GAMMA+EXPANSION should fail gate");

const slow = validateXauAlertPayload({
  ...valid,
  execution: { ...valid.execution, eval_seconds: 20 },
});
assert(slow.ok && !slow.gate_passed, "eval_seconds>15 should fail gate");

const missing = validateXauAlertPayload({ symbol: "XAUUSD" });
assert(!missing.ok && missing.errors.length > 0, "missing fields should fail");

const html = formatXauAlertHtml(ok.payload!, true, []);
assert(html.includes("<pre>") && html.includes("POC"), "html should include pre levels");
assert(!html.includes("<script>"), "no raw script");
assert(formatXauAlertHtml(ok.payload!, false, ["x"]).includes("SKIP"), "skip label");

console.log("xau-alert tests passed");

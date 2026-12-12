/**
 * XAU signal grade filter
 * A = auto-alert only | B = watchlist | C = weak | NONE = no trade
 */
export type SignalGrade = "A" | "B" | "C" | "NONE";

export type GradeInput = {
  bias: "BUY" | "SELL" | "WAIT";
  score: number;
  planValid: boolean;
  layers: { structure: boolean; zone: boolean; volume: boolean; ltf: boolean };
  choch: "bullish" | "bearish" | null;
  price: number;
  entryLow: number | null;
  entryHigh: number | null;
  stop: number | null;
  rr1: number | null;
  gexSource: string;
};

/** Session window Africa/Nairobi: London → NY (best XAU liquidity) */
export function inPreferredSession(now = new Date()): boolean {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const map = Object.fromEntries(parts.filter((p) => p.type !== "literal").map((p) => [p.type, p.value]));
  const wd = map.weekday ?? "";
  if (wd === "Sat" || wd === "Sun") return false;
  const mins = Number(map.hour) * 60 + Number(map.minute);
  return mins >= 10 * 60 && mins <= 20 * 60;
}

export function isWeekendNairobi(now = new Date()): boolean {
  const wd = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Nairobi",
    weekday: "short",
  }).format(now);
  return wd === "Sat" || wd === "Sun";
}

/**
 * A-grade checklist (all required for auto-push):
 * - BUY/SELL + planValid + LTF
 * - score 4/4 OR (3/4 + CHoCH + structure + zone)
 * - price near entry, entry width ≤ 16 pts, TP1 R:R ≥ 1.5
 * - weekday + Nairobi 10:00–20:00 session
 * - GEX auto/manual preferred (4/4 can still A with cached)
 */
export function computeSignalGrade(r: GradeInput): { grade: SignalGrade; gradeReasons: string[] } {
  const why: string[] = [];
  if (r.bias === "WAIT" || !r.planValid) {
    return { grade: "NONE", gradeReasons: ["No executable plan"] };
  }
  if (!r.layers.ltf) {
    return { grade: "C", gradeReasons: ["Missing LTF confirmation"] };
  }
  if (r.score < 3) {
    return { grade: "C", gradeReasons: [`Score ${r.score}/4 below minimum`] };
  }

  const entryW =
    r.entryLow != null && r.entryHigh != null ? Math.abs(r.entryHigh - r.entryLow) : 999;
  const nearEntry =
    r.entryLow != null &&
    r.entryHigh != null &&
    r.price >= r.entryLow - 6 &&
    r.price <= r.entryHigh + 6;
  const rrOk = r.rr1 != null && r.rr1 >= 1.5;
  const tightEntry = entryW <= 16;
  const sessionOk = inPreferredSession();
  const weekend = isWeekendNairobi();
  const gexStrong = r.gexSource === "auto" || r.gexSource === "manual";
  const structureOk = r.layers.structure && r.layers.zone;
  const fullConfluence = r.score >= 4;
  const strongThree = r.score >= 3 && !!r.choch && structureOk && r.layers.ltf;

  if (weekend) why.push("Weekend — no A-grade");
  if (!sessionOk) why.push("Outside London–NY window (Nairobi 10:00–20:00)");
  if (!nearEntry) why.push("Price not near entry band");
  if (!rrOk) why.push("TP1 R:R < 1.5");
  if (!tightEntry) why.push(`Entry width ${entryW.toFixed(1)} > 16 pts`);
  if (!structureOk) why.push("Structure/zone incomplete");
  if (!fullConfluence && !strongThree) why.push("Need 4/4 or 3/4+CHoCH");
  if (!gexStrong) why.push(`GEX source=${r.gexSource} (prefer auto/manual)`);

  const aCore =
    !weekend &&
    sessionOk &&
    nearEntry &&
    rrOk &&
    tightEntry &&
    structureOk &&
    r.layers.ltf &&
    (fullConfluence || strongThree);

  if (aCore && (gexStrong || r.score >= 4)) {
    if (!gexStrong) why.push("A-grade with non-live GEX — size down");
    return { grade: "A", gradeReasons: why.length ? why : ["Full A-grade checklist passed"] };
  }

  if (!weekend && r.score >= 3 && r.layers.ltf && nearEntry && rrOk) {
    return { grade: "B", gradeReasons: why.length ? why : ["Tradeable but not auto-alert quality"] };
  }

  return { grade: "C", gradeReasons: why.length ? why : ["Weak confluence"] };
}

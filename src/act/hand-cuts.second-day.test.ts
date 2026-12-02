import { describe, expect, test } from "bun:test";
import { secondDay } from "./hand-cuts.ts";

const prior = { day: "2026-12-01", weeksLeft: 5 };
const base = { target: "Chimere Dike", drop: "Jordyn Tyson", prior, exempt: false };

describe("hand tool second day", () => {
  test("Tuesday's margin was negative: refused, with the day named", () => {
    const r = secondDay({ ...base, targetPrior: 48.5, dropPrior: 55.5 });
    expect(r.line).toBe("second day: on 2026-12-01 Chimere Dike 9.7/wk for Jordyn Tyson 11.1/wk = -1.4/wk");
    expect(r.refusal).toContain("the margin is one day old: under 1.0 points per week on 2026-12-01's value");
    expect(r.refusal).toContain("--override to insist.");
  });
  test("a margin on both days passes", () => {
    const r = secondDay({ ...base, targetPrior: 62, dropPrior: 55.5 });
    expect(r.line).toContain("= +1.3/wk");
    expect(r.refusal).toBeNull();
  });
  test("no earlier day stored, or a value missing: refused", () => {
    expect(secondDay({ ...base, prior: null, targetPrior: 1, dropPrior: 1 })).toEqual({ line: "second day: no earlier day's value is stored", refusal: expect.stringContaining("one day old") });
    expect(secondDay({ ...base, targetPrior: undefined, dropPrior: 1 }).line).toBe("second day: Chimere Dike has no value on 2026-12-01");
    expect(secondDay({ ...base, targetPrior: 1, dropPrior: undefined }).refusal).not.toBeNull();
  });
  test("cover or a kicker/defense cut: printed, never refused", () => {
    expect(secondDay({ ...base, exempt: true, targetPrior: 48.5, dropPrior: 55.5 }).refusal).toBeNull();
    expect(secondDay({ ...base, exempt: true, prior: null, targetPrior: undefined, dropPrior: undefined }).refusal).toBeNull();
  });
});

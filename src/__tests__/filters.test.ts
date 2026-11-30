import { describe, expect, it } from "vitest";
import { toApplied, type FilterRow } from "../pg/filters";

const row = (p: Partial<FilterRow>): FilterRow => ({ id: "r1", column: "c", op: "eq", value: "", value2: "", ...p });

describe("toApplied", () => {
  it("maps simple comparisons to a single value", () => {
    expect(toApplied([row({ op: "gt", value: "5" })], false, "").filters).toEqual([{ column: "c", op: "gt", value: "5" }]);
  });

  it("splits IN lists and trims blanks", () => {
    expect(toApplied([row({ op: "in", value: " a, b ,, c " })], false, "").filters[0]).toEqual({ column: "c", op: "in", values: ["a", "b", "c"] });
  });

  it("sends both BETWEEN bounds and no value for NULL checks", () => {
    const f = toApplied([row({ op: "between", value: "1", value2: "9" }), row({ op: "is_null", value: "ignored" })], true, "").filters;
    expect(f[0]).toEqual({ column: "c", op: "between", values: ["1", "9"] });
    expect(f[1]).toEqual({ column: "c", op: "is_null" });
  });

  it("keeps OR and drops a blank raw clause", () => {
    const a = toApplied([], true, "   ");
    expect(a.any).toBe(true);
    expect(a.raw).toBeUndefined();
    expect(toApplied([], false, " id > 1 ").raw).toBe("id > 1");
  });
});

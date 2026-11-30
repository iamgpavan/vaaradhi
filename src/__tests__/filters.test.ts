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

import { chipLabel, opForColumn, opsFor, typeKind, withoutFilter } from "../pg/filters";

describe("column types", () => {
  it("groups engine type names into families", () => {
    expect(typeKind("character varying(255)")).toBe("text");
    expect(typeKind("TEXT")).toBe("text");
    expect(typeKind("string")).toBe("text");
    expect(typeKind("bigint")).toBe("number");
    expect(typeKind("numeric(10,2)?")).toBe("number");
    expect(typeKind("double")).toBe("number");
    expect(typeKind("timestamp with time zone")).toBe("date");
    expect(typeKind("datetime")).toBe("date");
    expect(typeKind("boolean")).toBe("bool");
    expect(typeKind("tinyint(1)")).toBe("bool");
    expect(typeKind("jsonb")).toBe("other");
    expect(typeKind(undefined)).toBe("other");
  });

  it("offers type-appropriate operators and keeps a still-valid one", () => {
    expect(opsFor("text")[0]).toBe("contains");
    expect(opsFor("number")).toContain("between");
    expect(opsFor("bool")).not.toContain("contains");
    expect(opForColumn("gt", "number")).toBe("gt");
    expect(opForColumn("gt", "text")).toBe("contains");
    expect(opForColumn("contains", "bool")).toBe("eq");
    // An untouched default follows the column; a hand-picked one stays.
    expect(opForColumn("eq", "text", "number")).toBe("contains");
    expect(opForColumn("ne", "text", "number")).toBe("ne");
  });
});

describe("filter chips", () => {
  it("labels each operator shape", () => {
    expect(chipLabel({ column: "s", op: "eq", value: "a" })).toBe("s = a");
    expect(chipLabel({ column: "n", op: "between", values: ["1", "9"] })).toBe("n between 1–9");
    expect(chipLabel({ column: "n", op: "in", values: ["1", "2"] })).toBe("n in (1, 2)");
    expect(chipLabel({ column: "d", op: "is_null" })).toBe("d is null");
  });

  it("drops one filter and keeps the rest", () => {
    const a = { any: true, filters: [{ column: "a", op: "eq" as const, value: "1" }, { column: "b", op: "eq" as const, value: "2" }] };
    expect(withoutFilter(a, 0)).toEqual({ any: true, filters: [{ column: "b", op: "eq", value: "2" }] });
  });
});

import { invalidValue } from "../pg/filters";

describe("value checks before apply", () => {
  const row = (op: FilterRow["op"], value: string, value2 = "") => ({ op, value, value2 });
  it("flags non-numbers on number columns and non-uuids on uuid columns", () => {
    expect(invalidValue("integer", row("eq", "2220"))).toBeUndefined();
    expect(invalidValue("numeric(10,2)", row("gt", "-1.5e3"))).toBeUndefined();
    expect(invalidValue("integer", row("eq", "abc"))).toBe('"abc" is not a number');
    expect(invalidValue("uuid", row("eq", "2220"))).toBe('"2220" is not a uuid');
    expect(invalidValue("uuid", row("in", "a00a77fd-9a6b-4fda-9771-41722df07793, nope"))).toBe('"nope" is not a uuid');
    expect(invalidValue("integer", row("between", "1", ""))).toBe("Enter a number");
  });
  it("leaves pattern ops, null checks and other types alone", () => {
    expect(invalidValue("uuid", row("contains", "a00a"))).toBeUndefined();
    expect(invalidValue("integer", row("is_null", ""))).toBeUndefined();
    expect(invalidValue("text", row("eq", "anything"))).toBeUndefined();
    expect(invalidValue(undefined, row("eq", "x"))).toBeUndefined();
  });
});

describe("typeKind edge cases", () => {
  it("does not treat ranges or arrays as numbers", () => {
    for (const t of ["int4range", "int8range", "numrange", "integer[]", "int4[]", "_int4"]) expect(typeKind(t)).toBe("other");
    for (const t of ["int", "int4", "integer", "bigint", "smallint", "numeric(10,2)", "double precision", "float8", "serial"]) expect(typeKind(t)).toBe("number");
    expect(invalidValue("int4range", { op: "eq", value: "[1,5)", value2: "" })).toBeUndefined();
  });

  it("flags an unchosen boolean value", () => {
    expect(invalidValue("boolean", { op: "eq", value: "", value2: "" })).toBe("Choose true or false");
    expect(invalidValue("boolean", { op: "eq", value: "true", value2: "" })).toBeUndefined();
  });
});

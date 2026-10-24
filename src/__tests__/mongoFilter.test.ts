import { describe, expect, it } from "vitest";
import { cellText, documentsToGrid, toMongoFilter, typedValue } from "../mongo/mongoFilter";

describe("typedValue", () => {
  it("coerces by sampled type", () => {
    expect(typedValue("42", ["number"])).toBe(42);
    expect(typedValue("42", ["string"])).toBe("42");
    expect(typedValue("true", ["bool"])).toBe(true);
    expect(typedValue("65f0c0ffee0000000000abcd", ["objectId"])).toEqual({ $oid: "65f0c0ffee0000000000abcd" });
    expect(typedValue("2026-01-02", ["date"])).toEqual({ $date: "2026-01-02T00:00:00.000Z" });
    expect(typedValue("abc", ["number"])).toBe("abc");
  });
});

describe("toMongoFilter", () => {
  const types = { age: ["number"], name: ["string"], _id: ["objectId"] };
  it("builds single and combined conditions", () => {
    expect(toMongoFilter({ any: false, filters: [{ column: "age", op: "gte", value: "18" }] }, types)).toEqual({ age: { $gte: 18 } });
    expect(
      toMongoFilter({ any: true, filters: [{ column: "age", op: "lt", value: "5" }, { column: "name", op: "eq", value: "x" }] }, types),
    ).toEqual({ $or: [{ age: { $lt: 5 } }, { name: "x" }] });
    expect(toMongoFilter({ any: false, filters: [] }, types)).toEqual({});
  });
  it("escapes regex metacharacters in text matches", () => {
    expect(toMongoFilter({ any: false, filters: [{ column: "name", op: "contains", value: "a.b*(" }] }, types)).toEqual({
      name: { $regex: "a\\.b\\*\\(", $options: "i" },
    });
  });
  it("handles in, between and null checks", () => {
    expect(toMongoFilter({ any: false, filters: [{ column: "age", op: "in", values: ["1", "2"] }] }, types)).toEqual({ age: { $in: [1, 2] } });
    expect(toMongoFilter({ any: false, filters: [{ column: "age", op: "between", values: ["1", "9"] }] }, types)).toEqual({ age: { $gte: 1, $lte: 9 } });
    expect(toMongoFilter({ any: false, filters: [{ column: "name", op: "not_null" }] }, types)).toEqual({ name: { $ne: null } });
  });
});

describe("grid conversion", () => {
  it("unions keys with _id first and renders extended JSON compactly", () => {
    const g = documentsToGrid([{ name: "a", _id: { $oid: "1" } }, { _id: { $oid: "2" }, tags: ["x"], at: { $date: "2026-01-01T00:00:00Z" } }]);
    expect(g.columns.map((c) => c.name)).toEqual(["_id", "name", "tags", "at"]);
    expect(g.rows[1]).toEqual(["2", null, '["x"]', "2026-01-01T00:00:00Z"]);
    expect(cellText(undefined)).toBeNull();
  });
});

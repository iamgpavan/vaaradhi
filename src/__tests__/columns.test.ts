import { describe, expect, it } from "vitest";
import { columnWidth, MAX_COL, MIN_COL, shortType } from "../grid/columns";
import { streamFields } from "../workspace/streamFields";

describe("shortType", () => {
  it("abbreviates verbose SQL type names and keeps modifiers", () => {
    expect(shortType("character varying(255)")).toBe("varchar(255)");
    expect(shortType("character varying?")).toBe("varchar?");
    expect(shortType("timestamp with time zone")).toBe("timestamptz");
    expect(shortType("timestamp(3) without time zone")).toBe("timestamp");
    expect(shortType("double precision")).toBe("float8");
    expect(shortType("jsonb?")).toBe("jsonb?");
    expect(shortType("character(2)")).toBe("char(2)");
  });
});

describe("columnWidth", () => {
  it("fits the header when values are short", () => {
    const w = columnWidth("version_num", "character varying(32)", ["a1b2c3"]);
    expect(w).toBeGreaterThan(columnWidth("version_num", undefined, ["a1b2c3"]));
    expect(w).toBeLessThanOrEqual(MAX_COL);
  });

  it("grows with content but is clamped", () => {
    expect(columnWidth("id", "int", ["1"])).toBe(MIN_COL);
    expect(columnWidth("note", "text", ["x".repeat(500)])).toBe(MAX_COL);
    expect(columnWidth("note", "text", ["short\n" + "x".repeat(500)])).toBeLessThan(MAX_COL);
  });
});

describe("streamFields", () => {
  it("pairs flat fields and parses JSON objects only", () => {
    const f = streamFields(["data", '{"a": 1}', "init", "stream_created", "n", "42", "bad", "{oops"]);
    expect(f.map((x) => x.key)).toEqual(["data", "init", "n", "bad"]);
    expect(f[0].json).toEqual({ a: 1 });
    expect(f[1].json).toBeUndefined();
    expect(f[2].json).toBeUndefined();
    expect(f[3].json).toBeUndefined();
  });
});

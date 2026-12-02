import { describe, expect, it } from "vitest";
import { columnKind, valueKind } from "../grid/columns";

describe("cell kinds", () => {
  it("from column types", () => {
    expect(columnKind("integer")).toBe("num");
    expect(columnKind("numeric(10,2)")).toBe("num");
    expect(columnKind("boolean")).toBe("bool");
    expect(columnKind("jsonb")).toBe("json");
    expect(columnKind("timestamp with time zone")).toBe("time");
    expect(columnKind("uuid")).toBe("uuid");
    expect(columnKind("character varying(20)")).toBe("text");
    expect(columnKind("point")).toBe("text");
    expect(columnKind("interval")).toBe("time");
    expect(columnKind("integer[]")).toBe("text");
    expect(columnKind("int(11) unsigned")).toBe("num");
    expect(columnKind("double precision")).toBe("num");
    expect(columnKind(undefined)).toBeUndefined();
  });
  it("from untyped values", () => {
    expect(valueKind("-12.5")).toBe("num");
    expect(valueKind("0012345678901234567890123456789012345")).toBe("text");
    expect(valueKind("true")).toBe("bool");
    expect(valueKind('{"a":1}')).toBe("json");
    expect(valueKind("2024-01-02 03:04:05+00")).toBe("time");
    expect(valueKind("hello")).toBe("text");
  });
});

import { score } from "../pg/QuickOpen";
describe("quick-open ranking", () => {
  it("prefers name prefix, then substring, then subsequence", () => {
    const s = (q: string, t: string) => score(q, "public", t);
    expect(s("ord", "orders")).toBeGreaterThan(s("ord", "user_orders"));
    expect(s("ord", "user_orders")).toBeGreaterThan(s("uo", "user_orders"));
    expect(s("xyz", "orders")).toBe(-1);
    expect(s("public.ord", "orders")).toBeGreaterThan(0);
  });
});

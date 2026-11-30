import { describe, expect, it } from "vitest";
import { uid } from "../id";

describe("uid", () => {
  it("never repeats, even across many calls", () => {
    const ids = new Set(Array.from({ length: 5000 }, () => uid("d")));
    expect(ids.size).toBe(5000);
  });
  it("keeps the prefix", () => {
    expect(uid("s").startsWith("s")).toBe(true);
  });
});

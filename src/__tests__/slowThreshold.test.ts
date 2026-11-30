import { describe, expect, it } from "vitest";
import { slowThreshold } from "../workspace/redisFormat";

describe("slowThreshold", () => {
  it("formats the slowlog-log-slower-than value", () => {
    expect(slowThreshold(10000)).toBe("10 ms");
    expect(slowThreshold(1500)).toBe("1.5 ms");
    expect(slowThreshold(500)).toBe("500 µs");
    expect(slowThreshold(0)).toMatch(/every command/);
    expect(slowThreshold(-1)).toMatch(/disabled/);
  });
  it("falls back when CONFIG is blocked", () => {
    expect(slowThreshold(null)).toMatch(/not readable/);
  });
});

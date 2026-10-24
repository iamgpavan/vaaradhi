// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyAppearance, effectiveAppearance, loadAppearance } from "../appearance";

describe("appearance", () => {
  beforeEach(() => {
    // Node ships its own localStorage stub; use a plain in-memory one.
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      clear: () => store.clear(),
    });
  });

  it("defaults to glass and remembers the choice", () => {
    expect(loadAppearance()).toBe("glass");
    applyAppearance("solid");
    expect(loadAppearance()).toBe("solid");
    expect(document.documentElement.dataset.appearance).toBe("solid");
    applyAppearance("glass");
    expect(document.documentElement.dataset.appearance).toBe("glass");
  });

  it("macOS Reduce transparency forces solid", () => {
    expect(effectiveAppearance("glass", true)).toBe("solid");
    expect(effectiveAppearance("glass", false)).toBe("glass");
    expect(effectiveAppearance("solid", false)).toBe("solid");
  });
});

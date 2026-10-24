// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyAppearance, applyTheme, effectiveAppearance, loadAppearance, loadTheme, nextTheme } from "../appearance";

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

  it("theme defaults to system, cycles, and is remembered", () => {
    expect(loadTheme()).toBe("system");
    expect(nextTheme("system")).toBe("light");
    expect(nextTheme("light")).toBe("dark");
    expect(nextTheme("dark")).toBe("system");
    applyTheme("dark");
    expect(loadTheme()).toBe("dark");
  });
});

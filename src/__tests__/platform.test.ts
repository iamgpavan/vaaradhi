// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { effectiveAppearance } from "../appearance";
import { keys, mod, platform, setPlatformForTests } from "../platform";

describe("platform", () => {
  afterEach(() => setPlatformForTests("mac"));

  it("keeps macOS shortcuts as symbols", () => {
    expect(keys("⌘⇧↵")).toBe("⌘⇧↵");
    expect(mod({ metaKey: true, ctrlKey: false })).toBe(true);
    expect(mod({ metaKey: false, ctrlKey: true })).toBe(false);
  });

  it("uses Ctrl on Windows and Linux", () => {
    for (const os of ["windows", "linux"] as const) {
      setPlatformForTests(os);
      expect(keys("⌘K")).toBe("Ctrl+K");
      expect(keys("Run all (⌘⇧↵)")).toBe("Run all (Ctrl+Shift+Enter)");
      expect(keys("⌘ + scroll or pinch")).toBe("Ctrl + scroll or pinch");
      expect(keys("⌃Space for columns")).toBe("Ctrl+Space for columns");
      expect(keys("⌘1 – ⌘9")).toBe("Ctrl+1 – Ctrl+9");
      expect(mod({ metaKey: false, ctrlKey: true })).toBe(true);
      expect(mod({ metaKey: true, ctrlKey: false })).toBe(false);
      expect(document.documentElement.classList.contains(`platform-${os}`)).toBe(true);
      expect(document.documentElement.classList.contains("platform-mac")).toBe(false);
    }
  });

  it("names the secret store and owner check per OS", () => {
    expect(platform.secretStore).toBe("Keychain");
    setPlatformForTests("windows");
    expect(platform.secretStore).toBe("Windows Credential Manager");
    expect(platform.authName).toBe("Windows Hello");
  });

  it("is always solid off macOS (no native blur)", () => {
    setPlatformForTests("linux");
    expect(effectiveAppearance("glass", false)).toBe("solid");
  });
});

/**
 * Per-OS differences the UI cares about: the shortcut modifier (⌘ on macOS,
 * Ctrl elsewhere), how shortcuts are written, and what the secret store and
 * owner check are called.
 */

type Os = "mac" | "windows" | "linux";

function detect(): Os {
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
  if (/Mac|iPhone|iPad|darwin/i.test(ua)) return "mac";
  if (/Windows/i.test(ua)) return "windows";
  return "linux";
}

let os: Os = detect();

/** Tests pin the platform so shortcut tests do not depend on the machine. */
export function setPlatformForTests(next: Os) {
  os = next;
  if (typeof document !== "undefined") applyPlatformClass();
}

export const platform = {
  get os(): Os {
    return os;
  },
  get isMac() {
    return os === "mac";
  },
  get secretStore() {
    return os === "mac" ? "Keychain" : os === "windows" ? "Windows Credential Manager" : "system keyring";
  },
  get authName() {
    return os === "mac" ? "Touch ID" : os === "windows" ? "Windows Hello" : "your system password";
  },
};

/** The shortcut modifier: ⌘ on macOS, Ctrl on Windows and Linux. */
export function mod(e: { metaKey: boolean; ctrlKey: boolean }): boolean {
  return os === "mac" ? e.metaKey : e.ctrlKey;
}

const SYMBOLS: [string, string][] = [
  ["⌘", "Ctrl+"],
  ["⌃", "Ctrl+"],
  ["⌥", "Alt+"],
  ["⇧", "Shift+"],
  ["↵", "Enter"],
];

/** Shortcut text as written on this OS: "⌘⇧↵" stays on macOS, "Ctrl+Shift+Enter" elsewhere. */
export function keys(text: string): string {
  if (os === "mac") return text;
  let out = text;
  for (const [sym, word] of SYMBOLS) out = out.split(sym).join(word);
  // "Ctrl+Ctrl+Space" (from ⌘⌃) and "Ctrl+ + scroll" read badly: tidy both.
  return out.replace(/(Ctrl\+)+/g, "Ctrl+").replace(/\+ \+/g, " +");
}

/** Mark the root so CSS can keep macOS-only chrome (traffic-light padding) to macOS. */
export function applyPlatformClass() {
  for (const o of ["mac", "windows", "linux"]) document.documentElement.classList.toggle(`platform-${o}`, o === os);
}

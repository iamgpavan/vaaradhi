/**
 * Glass or solid window. Glass lets the native macOS blur (applied in lib.rs)
 * show through translucent panels; solid keeps every panel opaque. Windows and
 * Linux have no blur behind the window, so they are always solid.
 */
import { platform } from "./platform";

export type Appearance = "glass" | "solid";

const KEY = "vaaradhi.appearance";

/** The user's choice; glass unless they picked solid. */
export function loadAppearance(): Appearance {
  try {
    return localStorage.getItem(KEY) === "solid" ? "solid" : "glass";
  } catch {
    return "glass";
  }
}

/** macOS "Reduce transparency" always wins over the user's choice; other systems are solid. */
export function effectiveAppearance(choice: Appearance, reduceTransparency: boolean): Appearance {
  return reduceTransparency || !platform.isMac ? "solid" : choice;
}

function reduceTransparency(): boolean {
  return window.matchMedia?.("(prefers-reduced-transparency: reduce)").matches ?? false;
}

export function applyAppearance(choice: Appearance) {
  document.documentElement.dataset.appearance = effectiveAppearance(choice, reduceTransparency());
  try {
    localStorage.setItem(KEY, choice);
  } catch {
    // Preference is a convenience; ignore storage failures.
  }
}

/**
 * Light, dark, or follow macOS. Set on the native window, so the webview's
 * prefers-color-scheme rules and the vibrancy behind it switch together.
 */
export type Theme = "system" | "light" | "dark";

const THEME_KEY = "vaaradhi.theme";
const THEMES: Theme[] = ["system", "light", "dark"];

export function loadTheme(): Theme {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return THEMES.includes(v as Theme) ? (v as Theme) : "system";
  } catch {
    return "system";
  }
}

/** Rail button order: System → Light → Dark → System. */
export function nextTheme(t: Theme): Theme {
  return THEMES[(THEMES.indexOf(t) + 1) % THEMES.length];
}

export function applyTheme(theme: Theme) {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Preference is a convenience; ignore storage failures.
  }
  // Outside Tauri (tests, plain browser) there is no window to theme.
  import("@tauri-apps/api/window")
    .then(({ getCurrentWindow }) => getCurrentWindow().setTheme(theme === "system" ? null : theme))
    .catch(() => {});
}

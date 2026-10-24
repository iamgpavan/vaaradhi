/**
 * Glass or solid window. Glass lets the native macOS blur (applied in lib.rs)
 * show through translucent panels; solid keeps every panel opaque.
 */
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

/** macOS "Reduce transparency" always wins over the user's choice. */
export function effectiveAppearance(choice: Appearance, reduceTransparency: boolean): Appearance {
  return reduceTransparency ? "solid" : choice;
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

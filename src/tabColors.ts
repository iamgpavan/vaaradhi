/**
 * Tab colors. Tabs on different databases get an automatic color (a stable
 * hash of the database name), and any tab can be given a color by hand.
 *
 * The palette deliberately leaves out red and amber: those mean production,
 * read-only and connection trouble elsewhere in the app.
 */
export const TAB_COLORS = ["blue", "teal", "green", "violet", "pink", "cyan", "lime", "slate"] as const;
export type TabColor = (typeof TAB_COLORS)[number];
/** A hand-picked color, or "none" to keep a tab uncolored even when auto would color it. */
export type ColorChoice = TabColor | "none";

/** Same input, same color, on every run and machine (FNV-1a). */
export function autoColor(key: string): TabColor {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return TAB_COLORS[(h >>> 0) % TAB_COLORS.length];
}

/** The color a tab shows: a hand pick wins, then auto (if enabled), else none. */
export function resolveColor(choice: ColorChoice | undefined, auto: TabColor | undefined): TabColor | undefined {
  if (choice === "none") return undefined;
  return choice ?? auto;
}

export const tableColorKey = (db: string, schema: string, table: string) => `${db}\u0000${schema}\u0000${table}`;

// UI preference only (database/table names, no data or secrets), like the
// remembered tab list.
const KEY = "vaaradhi.tabColors.v1";
const isChoice = (v: unknown): v is ColorChoice => v === "none" || (TAB_COLORS as readonly unknown[]).includes(v);

export function loadColors(profileId: string): Record<string, ColorChoice> {
  try {
    const all = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    const mine = all?.[profileId];
    if (!mine || typeof mine !== "object") return {};
    return Object.fromEntries(Object.entries(mine).filter(([, v]) => isChoice(v))) as Record<string, ColorChoice>;
  } catch {
    return {};
  }
}

/** Save (or with `undefined`, clear) one table's color; returns the profile's new map. */
export function saveColor(profileId: string, key: string, choice: ColorChoice | undefined): Record<string, ColorChoice> {
  const next = { ...loadColors(profileId) };
  if (choice) next[key] = choice;
  else delete next[key];
  try {
    const all = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    all[profileId] = next;
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    /* best-effort */
  }
  return next;
}

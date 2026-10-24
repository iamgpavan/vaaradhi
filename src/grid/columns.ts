/** Column display helpers shared by the schema tree and the grid. */

const SHORT_TYPES: [RegExp, string][] = [
  [/^character varying/, "varchar"],
  [/^character\b/, "char"],
  [/^timestamp(\(\d+\))? with time zone/, "timestamptz"],
  [/^timestamp(\(\d+\))? without time zone/, "timestamp"],
  [/^time(\(\d+\))? with time zone/, "timetz"],
  [/^time(\(\d+\))? without time zone/, "time"],
  [/^double precision/, "float8"],
  [/^boolean/, "bool"],
  [/^integer/, "int"],
];

/** Compact SQL type name: "character varying(255)" → "varchar(255)". Keeps a trailing "?" (nullable). */
export function shortType(type: string): string {
  for (const [re, short] of SHORT_TYPES) {
    const m = type.match(re);
    if (m) return short + type.slice(m[0].length);
  }
  return type;
}

const CHAR_PX = 7.3; // 12px UI monospace
const PAD_PX = 24;
export const MIN_COL = 80;
export const MAX_COL = 400;

/**
 * Initial column width from its header (name + type) and the longest of the first
 * `sample` values, clamped so one huge value cannot take over the grid.
 */
export function columnWidth(name: string, type: string | undefined, values: (string | null)[], sample = 50): number {
  const header = name.length + (type ? shortType(type).length + 1 : 0);
  let longest = header;
  for (let i = 0; i < Math.min(values.length, sample); i++) {
    const v = values[i];
    // First line only: multi-line values are clipped in the cell anyway.
    const len = v == null ? 4 : Math.min(v.indexOf("\n") === -1 ? v.length : v.indexOf("\n"), 80);
    if (len > longest) longest = len;
  }
  return Math.round(Math.min(MAX_COL, Math.max(MIN_COL, longest * CHAR_PX + PAD_PX)));
}

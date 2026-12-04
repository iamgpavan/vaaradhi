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
export function columnWidth(name: string, type: string | undefined, values: (string | null)[], sample = 50, max = MAX_COL): number {
  const header = name.length + (type ? shortType(type).length + 1 : 0);
  let longest = header;
  for (let i = 0; i < Math.min(values.length, sample); i++) {
    const v = values[i];
    // First line only: multi-line values are clipped in the cell anyway.
    const line = v == null ? 4 : v.indexOf("\n") === -1 ? v.length : v.indexOf("\n");
    const len = Math.min(line, max > MAX_COL ? Math.ceil(max / CHAR_PX) : 80);
    if (len > longest) longest = len;
  }
  return Math.round(Math.min(max, Math.max(MIN_COL, longest * CHAR_PX + PAD_PX)));
}

/** How a cell is drawn: numbers right-aligned, booleans as chips, JSON and times tinted. */
export type CellKind = "text" | "num" | "bool" | "json" | "time" | "uuid";

const NUMERIC = /^(smallint|integer|bigint|int\d?|tinyint|mediumint|numeric|decimal|real|double|float\d?|smallserial|serial|bigserial|money)\b(?!.*\[\])/i;

export function columnKind(type?: string): CellKind | undefined {
  if (!type) return undefined;
  if (/\[\]$/.test(type)) return "text";
  if (/^bool/i.test(type)) return "bool";
  if (/^tinyint\(1\)/i.test(type)) return "num";
  if (NUMERIC.test(type)) return "num";
  if (/json/i.test(type)) return "json";
  if (/uuid/i.test(type)) return "uuid";
  if (/date|time|interval/i.test(type)) return "time";
  return "text";
}

/** Kind of an untyped column from a sample of its values: one kind if they all agree, else text. */
export function inferKind(values: (string | null)[]): CellKind {
  let kind: CellKind | undefined;
  let seen = 0;
  for (const v of values) {
    if (v == null) continue;
    const k = valueKind(v);
    if (kind && k !== kind) return "text";
    kind = k;
    if (++seen >= 50) break;
  }
  return kind ?? "text";
}

/** Kind of an untyped value (query results carry no column types). */
export function valueKind(v: string): CellKind {
  if (/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(v) && v.length < 32) return "num";
  if (v === "true" || v === "false") return "bool";
  if (/^[{[]/.test(v) && /[}\]]$/.test(v)) return "json";
  if (/^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?([+-]\d{2}(:?\d{2})?|Z)?)?$/.test(v)) return "time";
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return "uuid";
  return "text";
}

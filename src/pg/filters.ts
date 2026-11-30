export type FilterOp =
  | "eq" | "ne" | "gt" | "gte" | "lt" | "lte"
  | "contains" | "not_contains" | "starts_with" | "ends_with"
  | "in" | "not_in" | "is_null" | "not_null" | "between";

export interface FilterRow {
  id: string;
  column: string;
  op: FilterOp;
  value: string;
  value2: string;
}

export interface AppliedFilters {
  filters: { column: string; op: FilterOp; value?: string; values?: string[] }[];
  any: boolean;
  raw?: string;
}

/** Everything the filter bar shows, so a table tab can hand it back after a remount. */
export interface FilterState {
  rows: FilterRow[];
  any: boolean;
  raw: string;
  showRaw: boolean;
  /** Last applied filters (what the grid shows). */
  applied: AppliedFilters;
}

export const EMPTY_APPLIED: AppliedFilters = { filters: [], any: false };
export const EMPTY_FILTER_STATE: FilterState = { rows: [], any: false, raw: "", showRaw: false, applied: EMPTY_APPLIED };

export function toApplied(rows: FilterRow[], any: boolean, raw: string): AppliedFilters {
  const split = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);
  return {
    any,
    raw: raw.trim() || undefined,
    filters: rows.map((r) =>
      r.op === "in" || r.op === "not_in"
        ? { column: r.column, op: r.op, values: split(r.value) }
        : r.op === "between"
          ? { column: r.column, op: r.op, values: [r.value, r.value2] }
          : r.op === "is_null" || r.op === "not_null"
            ? { column: r.column, op: r.op }
            : { column: r.column, op: r.op, value: r.value },
    ),
  };
}

export type TypeKind = "text" | "number" | "date" | "bool" | "other";

/** Rough family of a column type, across Postgres, MySQL, SQLite and Mongo type names. */
export function typeKind(type?: string): TypeKind {
  const t = (type ?? "").toLowerCase().replace(/\?$/, "").trim();
  if (!t) return "other";
  if (/^(bool|boolean|bit\(1\)|tinyint\(1\))/.test(t)) return "bool";
  if (/(^|\s)(date|time|timestamp|timestamptz|timetz|datetime|year|interval)\b/.test(t) || /^timestamp|^date|^time/.test(t)) return "date";
  // Ranges (int4range) and arrays (integer[]) take literals like `[1,5)` or `{1,2}`, so they are not numbers.
  if (/range\b|\[\]$|^_/.test(t)) return "other";
  if (/^((small|big|tiny|medium)?int(eger|[248])?|serial[248]?|(big|small)serial|numeric|decimal|real|double( precision)?|float[48]?|money|number|long|oid)(\s|\(|$)/.test(t)) return "number";
  if (/^(text|varchar|character|char|citext|string|name|nvarchar|nchar|longtext|mediumtext|tinytext|enum|clob)/.test(t)) return "text";
  return "other";
}

const TEXT_OPS: FilterOp[] = ["contains", "not_contains", "starts_with", "ends_with", "eq", "ne", "in", "not_in", "is_null", "not_null"];
const ORDERED_OPS: FilterOp[] = ["eq", "ne", "gt", "gte", "lt", "lte", "between", "in", "not_in", "is_null", "not_null"];
const BOOL_OPS: FilterOp[] = ["eq", "ne", "is_null", "not_null"];
const OTHER_OPS: FilterOp[] = ["eq", "ne", "contains", "not_contains", "in", "not_in", "is_null", "not_null"];

/** Operators that make sense for a column of this kind, most useful first. */
export function opsFor(kind: TypeKind): FilterOp[] {
  switch (kind) {
    case "text":
      return TEXT_OPS;
    case "number":
    case "date":
      return ORDERED_OPS;
    case "bool":
      return BOOL_OPS;
    default:
      return OTHER_OPS;
  }
}

export const defaultOp = (kind: TypeKind): FilterOp => (kind === "text" ? "contains" : "eq");

/**
 * Operator after switching to a column of `kind`. An untouched default follows the new column's
 * default; a hand-picked operator is kept when the new column supports it.
 */
export function opForColumn(current: FilterOp, kind: TypeKind, previous?: TypeKind): FilterOp {
  if (previous && current === defaultOp(previous)) return defaultOp(kind);
  return opsFor(kind).includes(current) ? current : defaultOp(kind);
}

export const OP_LABEL: Record<FilterOp, string> = {
  eq: "=",
  ne: "≠",
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
  contains: "contains",
  not_contains: "doesn't contain",
  starts_with: "starts with",
  ends_with: "ends with",
  in: "in (a, b, …)",
  not_in: "not in",
  between: "between",
  is_null: "is NULL",
  not_null: "is not NULL",
};

const SHORT_OP: Partial<Record<FilterOp, string>> = { in: "in", not_in: "not in", is_null: "is null", not_null: "not null" };

/** One-line label for an applied filter chip, e.g. `status = active`, `age between 1–9`. */
export function chipLabel(f: AppliedFilters["filters"][number]): string {
  const op = SHORT_OP[f.op] ?? OP_LABEL[f.op];
  if (f.op === "is_null" || f.op === "not_null") return `${f.column} ${op}`;
  if (f.op === "between") return `${f.column} ${op} ${f.values?.[0] ?? ""}–${f.values?.[1] ?? ""}`;
  if (f.op === "in" || f.op === "not_in") return `${f.column} ${op} (${(f.values ?? []).join(", ")})`;
  return `${f.column} ${op} ${f.value ?? ""}`;
}

/** Editor rows that reproduce applied filters, e.g. to discard unapplied edits. */
export function toRows(a: AppliedFilters, makeId: () => string): FilterRow[] {
  return a.filters.map((f) => ({
    id: makeId(),
    column: f.column,
    op: f.op,
    value: f.op === "in" || f.op === "not_in" ? (f.values ?? []).join(", ") : f.op === "between" ? (f.values?.[0] ?? "") : (f.value ?? ""),
    value2: f.op === "between" ? (f.values?.[1] ?? "") : "",
  }));
}

/** Applied filters without the one at `index`. */
export function withoutFilter(a: AppliedFilters, index: number): AppliedFilters {
  return { ...a, filters: a.filters.filter((_, i) => i !== index) };
}

const NUMBER_RE = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
const UUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** Ops whose values must parse as the column's type (pattern ops such as `contains` work on text). */
const TYPED_OPS = new Set<FilterOp>(["eq", "ne", "gt", "gte", "lt", "lte", "between", "in", "not_in"]);

/**
 * Why a row's value cannot be sent as-is, checked before the round trip so a typo in a number
 * or uuid shows next to the field instead of as a server error. Undefined when it looks fine.
 */
export function invalidValue(type: string | undefined, row: Pick<FilterRow, "op" | "value" | "value2">): string | undefined {
  if (!TYPED_OPS.has(row.op)) return;
  const t = (type ?? "").toLowerCase();
  const kind = typeKind(type);
  if (kind === "bool" && (row.op === "eq" || row.op === "ne") && !row.value.trim()) return "Choose true or false";
  const check = kind === "number" ? NUMBER_RE : /^uuid\b/.test(t) ? UUID_RE : undefined;
  if (!check) return;
  const values =
    row.op === "in" || row.op === "not_in"
      ? row.value.split(",").map((v) => v.trim()).filter(Boolean)
      : row.op === "between"
        ? [row.value.trim(), row.value2.trim()]
        : [row.value.trim()];
  const bad = values.find((v) => !check.test(v));
  if (bad === undefined) return;
  const what = kind === "number" ? "a number" : "a uuid";
  return bad === "" ? `Enter ${what}` : `"${bad}" is not ${what}`;
}

export const isActive = (a: AppliedFilters) => a.filters.length > 0 || !!a.raw;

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

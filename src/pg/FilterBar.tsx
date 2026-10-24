import { useState } from "react";
import { Code2, Filter as FilterIcon, Plus, X } from "lucide-react";
import type { GridColumn } from "../grid/DataGrid";

export type FilterOp =
  | "eq" | "ne" | "gt" | "gte" | "lt" | "lte"
  | "contains" | "not_contains" | "starts_with" | "ends_with"
  | "in" | "not_in" | "is_null" | "not_null" | "between";

export interface FilterRow {
  id: number;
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

const OPS: { op: FilterOp; label: string }[] = [
  { op: "eq", label: "=" },
  { op: "ne", label: "≠" },
  { op: "gt", label: ">" },
  { op: "gte", label: "≥" },
  { op: "lt", label: "<" },
  { op: "lte", label: "≤" },
  { op: "contains", label: "contains" },
  { op: "not_contains", label: "doesn't contain" },
  { op: "starts_with", label: "starts with" },
  { op: "ends_with", label: "ends with" },
  { op: "in", label: "in (a, b, …)" },
  { op: "not_in", label: "not in" },
  { op: "between", label: "between" },
  { op: "is_null", label: "is NULL" },
  { op: "not_null", label: "is not NULL" },
];

let seq = 0;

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

interface Props {
  columns: GridColumn[];
  onApply: (f: AppliedFilters) => void;
  /** Offer the raw SQL WHERE box (SQL engines only). */
  allowRaw?: boolean;
}

/** TablePlus-style filter rows plus an optional raw WHERE. Values are sent as bound parameters. */
export function FilterBar({ columns, onApply, allowRaw = true }: Props) {
  const [rows, setRows] = useState<FilterRow[]>([]);
  const [any, setAny] = useState(false);
  const [raw, setRaw] = useState("");
  const [showRaw, setShowRaw] = useState(false);

  const apply = (next = rows, nextAny = any, nextRaw = raw) => onApply(toApplied(next, nextAny, showRaw ? nextRaw : ""));
  const update = (id: number, patch: Partial<FilterRow>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const add = () => setRows((rs) => [...rs, { id: ++seq, column: columns[0]?.name ?? "", op: "eq", value: "", value2: "" }]);
  const clear = () => {
    setRows([]);
    setRaw("");
    setShowRaw(false);
    onApply({ filters: [], any: false });
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      apply();
    }
  };

  const active = rows.length > 0 || (showRaw && raw.trim());

  return (
    <div className={`filterbar ${active ? "has-filters" : ""}`} onKeyDown={onKey}>
      {rows.map((r, i) => (
        <div key={r.id} className="filter-row">
          <span className="filter-join">
            {i === 0 ? (
              "where"
            ) : (
              <button className="link-btn" onClick={() => setAny((a) => !a)} title="Toggle AND / OR">
                {any ? "or" : "and"}
              </button>
            )}
          </span>
          <select value={r.column} onChange={(e) => update(r.id, { column: e.target.value })}>
            {columns.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name}
              </option>
            ))}
          </select>
          <select value={r.op} onChange={(e) => update(r.id, { op: e.target.value as FilterOp })} className="filter-op">
            {OPS.map((o) => (
              <option key={o.op} value={o.op}>
                {o.label}
              </option>
            ))}
          </select>
          {r.op !== "is_null" && r.op !== "not_null" && (
            <input className="mono" value={r.value} onChange={(e) => update(r.id, { value: e.target.value })} placeholder={r.op === "in" || r.op === "not_in" ? "a, b, c" : "value"} spellCheck={false} autoFocus />
          )}
          {r.op === "between" && (
            <>
              <span className="muted small">and</span>
              <input className="mono" value={r.value2} onChange={(e) => update(r.id, { value2: e.target.value })} placeholder="value" spellCheck={false} />
            </>
          )}
          <button
            className="icon-btn sm"
            aria-label="Remove filter"
            onClick={() => {
              const next = rows.filter((x) => x.id !== r.id);
              setRows(next);
              apply(next);
            }}
          >
            <X size={12} />
          </button>
        </div>
      ))}
      {showRaw && (
        <div className="filter-row">
          <span className="filter-join">{rows.length ? "and" : "where"}</span>
          <input className="mono grow" value={raw} onChange={(e) => setRaw(e.target.value)} placeholder="raw SQL condition, e.g. created_at > now() - interval '1 day'" spellCheck={false} autoFocus />
        </div>
      )}
      <div className="filter-actions">
        <button className="btn ghost sm" onClick={add} disabled={!columns.length}>
          {rows.length ? <Plus size={12} /> : <FilterIcon size={12} />} {rows.length ? "Add" : "Filter"}
        </button>
        {allowRaw && (
          <button className={`btn ghost sm ${showRaw ? "on" : ""}`} onClick={() => setShowRaw((s) => !s)} title="Raw WHERE condition">
            <Code2 size={12} /> WHERE
          </button>
        )}
        <span className="spacer" />
        {active && (
          <>
            <button className="btn ghost sm" onClick={clear}>
              Clear
            </button>
            <button className="btn primary sm" onClick={() => apply()}>
              Apply ↵
            </button>
          </>
        )}
      </div>
    </div>
  );
}

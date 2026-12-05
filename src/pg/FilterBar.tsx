import { uid } from "../id";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Code2, Filter as FilterIcon, Plus, X } from "lucide-react";
import type { GridColumn } from "../grid/DataGrid";
import { shortType } from "../grid/columns";
import { SqlEditor } from "./SqlEditor";
import {
  chipLabel,
  defaultOp,
  EMPTY_FILTER_STATE,
  invalidValue,
  isActive,
  OP_LABEL,
  opForColumn,
  opsFor,
  toApplied,
  toRows,
  typeKind,
  withoutFilter,
  type AppliedFilters,
  type FilterOp,
  type FilterRow,
  type FilterState,
} from "./filters";
import { keys } from "../platform";

export type { AppliedFilters, FilterOp, FilterRow, FilterState } from "./filters";

interface Props {
  columns: GridColumn[];
  onApply: (f: AppliedFilters) => void;
  /** Offer the raw SQL WHERE box (SQL engines only). */
  allowRaw?: boolean;
  /** Restored state, e.g. when a table tab is remounted. */
  state?: FilterState;
  onStateChange?: (s: FilterState) => void;
  /** Controls shown at the start / end of the bar's single row (view toggle, refresh). */
  leading?: ReactNode;
  trailing?: ReactNode;
  /** Error from the last load, shown next to the conditions that caused it. */
  error?: string;
}

/**
 * One compact row: applied filters as chips, with an editor that opens below.
 * Values are always sent as bound parameters; the raw WHERE runs inside the engine's read-only guard.
 */
export function FilterBar({ columns, onApply, allowRaw = true, state, onStateChange, leading, trailing, error }: Props) {
  const init = state ?? EMPTY_FILTER_STATE;
  const [rows, setRows] = useState<FilterRow[]>(init.rows);
  const [any, setAny] = useState(init.any);
  const [raw, setRaw] = useState(init.raw);
  const [showRaw, setShowRaw] = useState(init.showRaw);
  const [applied, setApplied] = useState<AppliedFilters>(init.applied);
  // Open when there are conditions that were never applied; otherwise show chips.
  const [open, setOpen] = useState(() => (init.rows.length > 0 || init.showRaw) && !isActive(init.applied));

  const notify = useRef(onStateChange);
  notify.current = onStateChange;
  useEffect(() => {
    notify.current?.({ rows, any, raw, showRaw, applied });
  }, [rows, any, raw, showRaw, applied]);

  const byName = useMemo(() => new Map(columns.map((c) => [c.name, c])), [columns]);
  const kindOf = (name: string) => typeKind(byName.get(name)?.type);

  const problems = useMemo(() => new Map(rows.map((r) => [r.id, invalidValue(byName.get(r.column)?.type, r)])), [rows, byName]);
  // Shown once a value is typed, or after an Apply was refused, so a fresh empty row is not flagged.
  const [tried, setTried] = useState(false);
  const shownProblem = rows.map((r) => (tried || r.value.trim() || r.value2.trim() ? problems.get(r.id) : undefined)).find(Boolean);
  // An error belongs to what was last applied; once the conditions are edited it no longer describes them.
  const dirty = JSON.stringify(toApplied(rows, any, showRaw ? raw : "")) !== JSON.stringify(applied);

  // A failed load with filters applied reopens the editor, so the error shows next to its conditions.
  useEffect(() => {
    if (error && isActive(applied)) setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [error]);

  const commit = (next: AppliedFilters) => {
    setApplied(next);
    onApply(next);
  };
  const apply = (next = rows, nextAny = any, nextRaw = raw, nextShowRaw = showRaw) => {
    if (next.some((r) => invalidValue(byName.get(r.column)?.type, r))) {
      setTried(true);
      setOpen(true);
      return;
    }
    setTried(false);
    const a = toApplied(next, nextAny, nextShowRaw ? nextRaw : "");
    commit(a);
    if (isActive(a)) setOpen(false);
  };
  const update = (id: string, patch: Partial<FilterRow>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const add = () => {
    const first = columns[0];
    setRows((rs) => [...rs, { id: uid(), column: first?.name ?? "", op: defaultOp(typeKind(first?.type)), value: "", value2: "" }]);
    setOpen(true);
  };
  const removeRow = (id: string) => {
    const next = rows.filter((x) => x.id !== id);
    setRows(next);
    apply(next);
  };
  /**
   * Chips show what is applied, so removing one starts from `applied`, never from the editor rows,
   * which may hold edits that were closed without applying. Those edits are discarded.
   */
  const commitFromChips = (next: AppliedFilters) => {
    setRows(toRows(next, uid));
    setAny(next.any);
    setRaw(next.raw ?? "");
    setShowRaw(!!next.raw);
    setTried(false);
    commit(next);
  };
  const removeAt = (index: number) => commitFromChips(withoutFilter(applied, index));
  const removeRaw = () => commitFromChips({ ...applied, raw: undefined });
  const clear = () => {
    setRows([]);
    setRaw("");
    setShowRaw(false);
    setOpen(false);
    commit({ filters: [], any: false });
  };
  const toggleFilter = () => {
    if (!rows.length && !showRaw) add();
    else setOpen((o) => !o);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.defaultPrevented) return;
    const tag = (e.target as HTMLElement).tagName;
    // Only plain fields apply on Enter: buttons keep their own action, the WHERE editor takes newlines.
    if (e.key === "Enter" && (tag === "INPUT" || tag === "SELECT")) {
      e.preventDefault();
      apply();
    } else if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      (e.target as HTMLElement).blur?.();
    }
  };

  const count = applied.filters.length + (applied.raw ? 1 : 0);
  const editing = rows.length > 0 || showRaw;

  return (
    <div className={`filterbar ${count ? "has-filters" : ""} ${open ? "open" : ""}`} onKeyDown={onKey}>
      <div className="filter-head">
        {leading}
        <button
          className={`btn ghost sm filter-toggle ${open ? "on" : ""}`}
          onClick={toggleFilter}
          disabled={!columns.length}
          aria-expanded={open}
          title={count ? `${count} active filter${count === 1 ? "" : "s"}` : "Filter rows"}
        >
          <FilterIcon size={12} /> Filter
          {count > 0 && <span className="filter-count">{count}</span>}
        </button>
        {allowRaw && !open && !applied.raw && (
          <button
            className="btn ghost sm"
            onClick={() => {
              setShowRaw(true);
              setOpen(true);
            }}
            title="Raw SQL WHERE condition"
          >
            <Code2 size={12} /> WHERE
          </button>
        )}
        {!open && count > 0 && (
          <div className="filter-chips">
            {applied.filters.map((f, i) => (
              <span key={i} className="filter-chip">
                {i > 0 && <span className="chip-join">{applied.any ? "or" : "and"}</span>}
                <button className="chip-label mono" onClick={() => setOpen(true)} title={chipLabel(f)}>
                  {chipLabel(f)}
                </button>
                <button className="chip-x" aria-label={`Remove filter ${chipLabel(f)}`} onClick={() => removeAt(i)}>
                  <X size={11} />
                </button>
              </span>
            ))}
            {applied.raw && (
              <span className="filter-chip">
                {applied.filters.length > 0 && <span className="chip-join">and</span>}
                <button className="chip-label mono" onClick={() => setOpen(true)} title={applied.raw}>
                  WHERE {applied.raw}
                </button>
                <button
                  className="chip-x"
                  aria-label="Remove WHERE condition"
                  onClick={removeRaw}
                >
                  <X size={11} />
                </button>
              </span>
            )}
            <button className="btn ghost sm" onClick={clear}>
              Clear all
            </button>
          </div>
        )}
        <span className="spacer" />
        {trailing}
      </div>

      {open && (
        <div className="filter-editor">
          {rows.map((r, i) => {
            const kind = kindOf(r.column);
            return (
              <div key={r.id} className="filter-row">
                <span className="filter-join">
                  {i === 0 ? (
                    "where"
                  ) : (
                    <button className="link-btn" onClick={() => setAny((a) => !a)} title="Toggle AND / OR for all conditions">
                      {any ? "or" : "and"}
                    </button>
                  )}
                </span>
                <ColumnPicker
                  columns={columns}
                  value={r.column}
                  onChange={(column) => update(r.id, { column, op: opForColumn(r.op, kindOf(column), kind) })}
                />
                <select value={r.op} onChange={(e) => update(r.id, { op: e.target.value as FilterOp })} className="filter-op" aria-label="Operator">
                  {opsFor(kind).map((op) => (
                    <option key={op} value={op}>
                      {OP_LABEL[op]}
                    </option>
                  ))}
                </select>
                {r.op !== "is_null" && r.op !== "not_null" && (
                  <ValueInput kind={kind} op={r.op} value={r.value} invalid={problems.get(r.id)} onChange={(value) => update(r.id, { value })} autoFocus={i === rows.length - 1} />
                )}
                {r.op === "between" && (
                  <>
                    <span className="muted small">and</span>
                    <ValueInput kind={kind} op={r.op} value={r.value2} invalid={problems.get(r.id)} onChange={(value2) => update(r.id, { value2 })} />
                  </>
                )}
                <button className="icon-btn sm" aria-label="Remove condition" title="Remove condition" onClick={() => removeRow(r.id)}>
                  <X size={12} />
                </button>
              </div>
            );
          })}
          {showRaw && (
            <div className="filter-row raw">
              <span className="filter-join">{rows.length ? "and" : "where"}</span>
              <SqlEditor
                className="compact"
                ariaLabel="Raw WHERE condition"
                value={raw}
                onChange={setRaw}
                onRun={() => apply()}
                onRunAll={() => apply()}
                onEscape={() => setOpen(false)}
                schema={[]}
                columns={columns}
                placeholder={keys("created_at > now() - interval '1 day'   (⌘↵ to apply, ⌃Space for columns)")}
              />
            </div>
          )}
          {shownProblem ? (
            <div className="filter-error" role="alert">
              {shownProblem}
            </div>
          ) : (
            error && count > 0 && !dirty && <div className="filter-error" role="alert">{error}</div>
          )}
          <div className="filter-actions">
            <button className="btn ghost sm" onClick={add} disabled={!columns.length}>
              <Plus size={12} /> Condition
            </button>
            {allowRaw && (
              <button className={`btn ghost sm ${showRaw ? "on" : ""}`} onClick={() => setShowRaw((s) => !s)} title="Raw SQL WHERE condition">
                <Code2 size={12} /> WHERE
              </button>
            )}
            <span className="spacer" />
            {(editing || count > 0) && (
              <button className="btn ghost sm" onClick={clear}>
                Clear all
              </button>
            )}
            <button className="btn primary sm" onClick={() => apply()} disabled={!editing && !count}>
              Apply ↵
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function ValueInput({
  kind,
  op,
  value,
  invalid,
  onChange,
  autoFocus,
}: {
  kind: ReturnType<typeof typeKind>;
  op: FilterOp;
  value: string;
  invalid?: string;
  onChange: (v: string) => void;
  autoFocus?: boolean;
}) {
  if (kind === "bool" && (op === "eq" || op === "ne")) {
    return (
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label="Value" className="filter-value">
        <option value="">choose…</option>
        <option value="true">true</option>
        <option value="false">false</option>
      </select>
    );
  }
  const placeholder =
    op === "in" || op === "not_in" ? "a, b, c" : kind === "date" ? "2024-01-31 or 2024-01-31 12:00" : kind === "number" ? "number" : "value";
  return (
    <input
      className={`mono filter-value ${invalid && value.trim() ? "invalid" : ""}`}
      aria-invalid={invalid && value.trim() ? true : undefined}
      title={invalid && value.trim() ? invalid : undefined}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      inputMode={kind === "number" ? "decimal" : undefined}
      spellCheck={false}
      autoFocus={autoFocus}
      aria-label="Value"
    />
  );
}

/** Searchable column picker that shows each column's type. */
export function ColumnPicker({ columns, value, onChange }: { columns: GridColumn[]; value: string; onChange: (name: string) => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [index, setIndex] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const current = columns.find((c) => c.name === value);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? columns.filter((c) => c.name.toLowerCase().includes(s)) : columns;
  }, [columns, q]);

  const pick = (name: string) => {
    onChange(name);
    setOpen(false);
    setQ("");
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const d = e.key === "ArrowDown" ? 1 : -1;
      setIndex((i) => (shown.length ? (i + d + shown.length) % shown.length : 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (shown[index]) pick(shown[index].name);
    } else if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
    }
  };

  return (
    <div
      className="col-picker"
      ref={box}
      onBlur={(e) => {
        if (!box.current?.contains(e.relatedTarget as Node)) setOpen(false);
      }}
    >
      <button className="col-picker-btn" onClick={() => setOpen((o) => !o)} aria-haspopup="listbox" aria-expanded={open} aria-label="Column" title={current?.type ? `${value} · ${current.type}` : value}>
        <span className="col-picker-name mono">{value || "column"}</span>
        {current?.type && <span className="col-picker-type">{shortType(current.type)}</span>}
        <ChevronDown size={12} />
      </button>
      {open && (
        <div className="col-picker-pop">
          <input
            autoFocus
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setIndex(0);
            }}
            onKeyDown={onKey}
            placeholder="Find column"
            spellCheck={false}
            aria-label="Find column"
          />
          <ul role="listbox">
            {shown.map((c, i) => (
              <li
                key={c.name}
                role="option"
                aria-selected={c.name === value}
                className={`${i === index ? "on" : ""} ${c.name === value ? "current" : ""}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(c.name);
                }}
                onMouseEnter={() => setIndex(i)}
              >
                <span className="mono">{c.name}</span>
                {c.type && <span className="col-picker-type">{shortType(c.type)}</span>}
              </li>
            ))}
            {!shown.length && <li className="muted">No column matches</li>}
          </ul>
        </div>
      )}
    </div>
  );
}

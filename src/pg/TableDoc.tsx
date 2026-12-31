import { WriteLock, GridSkeleton } from "../ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, FileUp, Loader2, PanelRight, Plus, RefreshCw, Rows3, Search, Table2, TableProperties } from "lucide-react";
import { asApiError, type ResultSet } from "../api";
import { fetchFullValue } from "../grid/fullValue";
import { pageTotals } from "../grid/paging";
import { quoteIdent } from "./sql";
import { edgesFor } from "./fkCache";
import type { GraphEdge } from "./diagram/graph";
import { ENGINES } from "../types";
import { toApplied, type FilterRow } from "./filters";
import { uid } from "../id";
import type { MenuItem } from "../ContextMenu";
import {
  addInsert, changeCount, dropInsert, EMPTY_STAGED, isBinaryType, looksClipped, previewSql, stageInsertValue, stageUpdate, toEdits, toggleDelete,
  type Cell, type Staged,
} from "../grid/edits";
import { useConfirm } from "../useConfirm";
import { Kbd } from "../ui";
import { DataGrid, type ColumnWidths, type GridColumn, type SortKey } from "../grid/DataGrid";
import { useDraft } from "../useDraft";
import { ColumnPicker } from "../grid/ColumnPicker";
import { arrange, DEFAULT_LAYOUT, isDefault, toggle, type ColumnLayout } from "../grid/columnLayout";
import { Inspector, useInspectorPref } from "../grid/Inspector";
import type { SessionClient } from "../session";
import { FilterBar, type AppliedFilters } from "./FilterBar";
import { EMPTY_FILTER_STATE, isActive, type FilterState } from "./filters";
import { StructureView } from "./StructureView";
import { ImportDialog } from "../ImportDialog";
import { ExportAllButton, ExportStatus, exportFormats, useExport } from "../useExport";
import { keys, mod } from "../platform";

interface Rows {
  columns: GridColumn[];
  rows: (string | null)[][];
  total: number | null;
  estimated: boolean;
  elapsedMs: number;
}

const PAGE_SIZES = [100, 200, 500, 1000];

/** What a table tab remembers across a remount (memory only, never written to disk). */
export interface TableState {
  mode: "data" | "structure";
  filter: FilterState;
  sort: SortKey[];
  limit: number;
  /** Column names and types from the last successful load, so restored filters keep their operators even if the next load fails. */
  columns?: GridColumn[];
}

interface Props {
  client: SessionClient;
  schema: string;
  table: string;
  state?: TableState;
  onStateChange?: (s: TableState) => void;
  /** The visible tab: ⌘S saves staged changes. */
  active?: boolean;
  /** Has unsaved changes (the parent asks before closing the tab). */
  onDirtyChange?: (dirty: boolean) => void;
  /** Open a table (foreign key navigation), optionally filtered. */
  onOpenTable?: (schema: string, table: string, view?: TableState) => void;
}

/** A table view filtered to rows whose `columns` equal `values`. */
export function eqView(columns: string[], values: string[]): TableState {
  const rows: FilterRow[] = columns.map((column, i) => ({ id: uid("f"), column, op: "eq", value: values[i], value2: "" }));
  return { mode: "data", filter: { rows, any: false, raw: "", showRaw: false, applied: toApplied(rows, false, "") }, sort: [], limit: 200 };
}

const shortValue = (v: string) => (v.length > 24 ? `${v.slice(0, 23)}…` : v);

/** Incoming keys listed in the cell menu; the rest are behind More…. */
const MAX_INCOMING = 12;

interface KeyEntry {
  key: string;
  label: string;
  meta: string;
  disabled: boolean;
  onSelect: () => void;
}

/** A searchable list of every table that references the row, first the ones the menu left out. */
export function MoreIncomingKeys({ entries, total, onClose }: { entries: KeyEntry[]; total: number; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const hit = (e: KeyEntry) => !q || `${e.label} ${e.meta}`.toLowerCase().includes(q);
    // Listed first come after the 12 the menu already showed, so More… starts where it left off.
    const ordered = [...entries.slice(MAX_INCOMING), ...entries.slice(0, MAX_INCOMING)];
    return ordered.filter(hit);
  }, [entries, query]);
  useEffect(() => {
    listRef.current?.querySelector(".cursor")?.scrollIntoView?.({ block: "nearest" });
  }, [cursor]);
  const pick = (e: KeyEntry | undefined) => {
    if (!e || e.disabled) return;
    onClose();
    e.onSelect();
  };
  return (
    <div className="overlay light" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-label="Referencing tables">
        <div className="palette-search">
          <Search size={14} />
          <input
            autoFocus
            value={query}
            placeholder="Search referencing tables…"
            spellCheck={false}
            onChange={(e) => (setQuery(e.target.value), setCursor(0))}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              else if (e.key === "ArrowDown") (e.preventDefault(), setCursor((c) => Math.min(c + 1, shown.length - 1)));
              else if (e.key === "ArrowUp") (e.preventDefault(), setCursor((c) => Math.max(c - 1, 0)));
              else if (e.key === "Enter") pick(shown[cursor]);
            }}
          />
          <Kbd>esc</Kbd>
        </div>
        <div className="palette-list" ref={listRef}>
          {shown.map((e, i) => (
            <button key={e.key} className={`palette-item ${i === cursor ? "cursor" : ""}`} disabled={e.disabled} onMouseEnter={() => setCursor(i)} onClick={() => pick(e)}>
              <Table2 size={13} className="muted" />
              <span className="palette-name">{e.label}</span>
              <span className="palette-meta">{e.meta}</span>
            </button>
          ))}
          {!shown.length && <div className="palette-msg muted">{entries.length ? "No referencing tables match" : "No tables reference this row"}</div>}
        </div>
        <div className="palette-foot">
          {total} referencing table{total === 1 ? "" : "s"}
        </div>
      </div>
    </div>
  );
}

export function TableDoc({ client, schema, table, state, onStateChange, active, onDirtyChange, onOpenTable }: Props) {
  const { confirm, dialog } = useConfirm();
  const [mode, setMode] = useState<"data" | "structure">(state?.mode ?? "data");
  // Column widths survive tab switches and remounts (memory only, like drafts).
  const [widths, setWidths] = useDraft<ColumnWidths>(client, `grid:${schema}.${table}`, {});
  const [layout, setLayout] = useDraft<ColumnLayout>(client, `cols:${schema}.${table}`, DEFAULT_LAYOUT);
  const [data, setData] = useState<Rows>();
  const [columns, setColumns] = useState<GridColumn[]>(state?.columns ?? []);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [sort, setSort] = useState<SortKey[]>(state?.sort ?? []);
  const exporter = useExport(client);
  const [filterState, setFilterState] = useState<FilterState>(state?.filter ?? EMPTY_FILTER_STATE);
  const [filters, setFilters] = useState<AppliedFilters>(state?.filter.applied ?? EMPTY_FILTER_STATE.applied);
  const [limit, setLimit] = useState(state?.limit ?? 200);
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<number>();
  /** Primary-key columns; undefined until known. */
  const [pk, setPk] = useState<string[]>();
  const [staged, setStaged] = useState<Staged>(EMPTY_STAGED);
  /** Whole values read back for clipped cells, by `${row}:${col}` of the loaded page. */
  const [full, setFull] = useState<Record<string, Cell>>({});
  /** An exact count asked for from the footer, replacing the estimate until the next load. */
  const [exact, setExact] = useState<{ n?: number; busy?: boolean; error?: string }>();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [showRow, setShowRow] = useInspectorPref();
  /** After a save: a short confirmation and a brief highlight on the rows that were updated. */
  const [saved, setSaved] = useState<{ text: string; rows: number[] }>();
  /** The loaded row whose full list of referencing tables is open (from the cell menu's More…). */
  const [moreIncoming, setMoreIncoming] = useState<number>();
  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(undefined), 2600);
    return () => clearTimeout(t);
  }, [saved]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const r = await client.call<Rows>({ op: "tableRows", schema, table, ...filters, sort, limit, offset });
      setData(r);
      setMoreIncoming(undefined);
      setColumns(r.columns);
      setFull({});
      setExact(undefined);
      setSelected(undefined);
      // Staged changes point at row positions of the old page.
      setStaged(EMPTY_STAGED);
      setSaveError(undefined);
    } catch (e) {
      setError(asApiError(e).message);
      setSelected(undefined);
    } finally {
      setLoading(false);
    }
  }, [client, schema, table, filters, sort, limit, offset]);

  useEffect(() => {
    if (mode === "data") load();
  }, [load, mode]);

  const notify = useRef(onStateChange);
  notify.current = onStateChange;
  useEffect(() => {
    notify.current?.({ mode, filter: filterState, sort, limit, columns });
  }, [mode, filterState, sort, limit, columns]);

  useEffect(() => {
    let live = true;
    client
      .call<{ columns: { name: string; primaryKey: boolean }[] }>({ op: "tableStructure", schema, table })
      .then((r) => live && setPk(r.columns.filter((c) => c.primaryKey).map((c) => c.name)))
      .catch(() => live && setPk([]));
    return () => {
      live = false;
    };
  }, [client, schema, table]);

  // Declared foreign keys from and to this table (engines that draw a diagram).
  const [edges, setEdges] = useState<GraphEdge[]>([]);
  useEffect(() => {
    if (!onOpenTable || !ENGINES[client.engine]?.diagram) return;
    let live = true;
    edgesFor(client, schema).then((e) => live && setEdges(e));
    return () => {
      live = false;
    };
  }, [client, schema, onOpenTable]);
  const outgoing = useMemo(() => edges.filter((e) => e.fromSchema === schema && e.fromTable === table), [edges, schema, table]);
  const incoming = useMemo(() => edges.filter((e) => e.toSchema === schema && e.toTable === table), [edges, schema, table]);
  const fkColumns = useMemo(() => new Set(outgoing.flatMap((e) => e.fromColumns)), [outgoing]);

  const count = changeCount(staged);
  const dirtyRef = useRef(onDirtyChange);
  dirtyRef.current = onDirtyChange;
  useEffect(() => {
    dirtyRef.current?.(count > 0);
  }, [count]);

  /** Run `fn` (reload, page, sort, filter), first asking to discard staged changes. */
  const guard = async (fn: () => void) => {
    if (count && !(await confirm({ title: "Discard changes", message: `Discard ${count} unsaved change${count > 1 ? "s" : ""} to ${table}?`, action: "Discard" }))) return;
    setStaged(EMPTY_STAGED);
    fn();
  };

  // Editing needs a writable session and a primary key to address rows.
  const editable = !client.readOnly && !!pk?.length && !!data && !error;
  const [importing, setImporting] = useState(false);
  const names = useMemo(() => data?.columns.map((c) => c.name) ?? [], [data]);
  const nIns = staged.inserts.length;
  const viewRows = useMemo<Cell[][]>(() => {
    if (!data) return [];
    const inserted = staged.inserts.map((ins) => names.map((n) => (n in ins ? ins[n] : null)));
    const loaded = data.rows.map((r0, i) => {
      const r = r0.some((_, j) => `${i}:${j}` in full) ? r0.map((v, j) => (`${i}:${j}` in full ? full[`${i}:${j}`] : v)) : r0;
      const u = staged.updates[i];
      return u ? r.map((v, j) => (names[j] in u ? u[names[j]] : v)) : r;
    });
    return [...inserted, ...loaded];
  }, [data, staged, names, full]);
  // Hidden / reordered columns: the grid shows `shown`; callbacks map back to table columns.
  const shown = useMemo(() => arrange(names, layout), [names, layout]);
  const identity = isDefault(names, shown);
  const gridColumns = useMemo(() => (!data ? [] : identity ? data.columns : shown.map((i) => data.columns[i])), [data, shown, identity]);
  const gridRows = useMemo(() => (identity ? viewRows : viewRows.map((r) => shown.map((i) => r[i]))), [viewRows, shown, identity]);
  const real = (c: number) => shown[c];
  /** Grid row → staged insert index, or loaded row index. */
  const at = (r: number) => (r < nIns ? { ins: r } : { row: r - nIns });
  const pkClipped = (row: number) => pk!.some((k) => looksClipped(data!.rows[row][names.indexOf(k)]));
  /** A loaded cell as read, with its whole value once fetched. */
  const loadedCell = (row: number, c: number): Cell => (`${row}:${c}` in full ? full[`${row}:${c}`] : data!.rows[row][c]);
  /** Read the whole of a clipped cell of the selected row, by primary key. */
  const loadFull = async (r: number, c: number) => {
    const row = at(r).row!;
    const key = Object.fromEntries(pk!.map((k) => [k, data!.rows[row][names.indexOf(k)]]));
    const run = (text: string, params: { name: string; value: string | null }[]) => client.call<ResultSet>({ op: "query", text, params });
    const v = await fetchFullValue(run, client.engine, schema, table, names[c], key);
    setFull((f) => ({ ...f, [`${row}:${c}`]: v }));
  };
  const canLoadFull = (r: number) => !!data && !!pk?.length && at(r).row != null && !pkClipped(at(r).row!);

  const canEdit = (r: number, c: number) => {
    if (!editable || isBinaryType(data!.columns[c].type)) return false;
    const p = at(r);
    if (p.ins != null) return true;
    return !staged.deletes.includes(p.row!) && !looksClipped(loadedCell(p.row!, c)) && !pkClipped(p.row!);
  };
  const onEdit = (r: number, c: number, value: Cell) => {
    const p = at(r);
    setStaged((s) => (p.ins != null ? stageInsertValue(s, p.ins, names[c], value) : stageUpdate(s, p.row!, names[c], value, loadedCell(p.row!, c))));
  };
  const deleteRow = (r: number) => {
    if (!editable) return;
    const p = at(r);
    if (p.ins != null) setStaged((s) => dropInsert(s, p.ins!));
    else if (!pkClipped(p.row!)) setStaged((s) => toggleDelete(s, p.row!));
  };
  /** Jump to `toTable` filtered to rows whose `keyCols` equal this row's `cols`, as saved. */
  const jumpTo = (row: number, cols: string[], keyCols: string[], toSchema: string, toTable: string, verb: string): KeyEntry => {
    const vals = cols.map((col) => {
      const j = names.indexOf(col);
      return j < 0 ? null : loadedCell(row, j);
    });
    const usable = vals.every((v) => v != null && !looksClipped(v));
    const cond = keyCols.map((k, i) => `${k} = ${vals[i] == null ? "NULL" : shortValue(vals[i]!)}`).join(" and ");
    const target = toSchema && toSchema !== schema ? `${toSchema}.${toTable}` : toTable;
    return { key: `${toSchema}\u0000${toTable}\u0000${keyCols.join(",")}\u0000${cols.join(",")}`, label: `${verb} ${target} where ${cond}`, meta: keyCols.join(", "), disabled: !usable, onSelect: () => onOpenTable!(toSchema, toTable, eqView(keyCols, vals as string[])) };
  };
  const incomingEntry = (row: number, e: GraphEdge) => jumpTo(row, e.toColumns, e.fromColumns, e.fromSchema, e.fromTable, "Rows in");
  const moreEntries = useMemo(() => (moreIncoming == null ? [] : incoming.map((e) => incomingEntry(moreIncoming, e))), [moreIncoming, incoming, names, full]);

  /** "Open the referenced row" / "rows referencing this one", from the row as saved. */
  const fkMenu = (r: number, c: number): MenuItem[] => {
    const p = at(r);
    if (!onOpenTable || p.row == null || !data) return [];
    const items: MenuItem[] = outgoing.filter((e) => e.fromColumns.includes(names[c])).map((e) => jumpTo(p.row!, e.fromColumns, e.toColumns, e.toSchema, e.toTable, "Open"));
    for (const e of incoming.slice(0, MAX_INCOMING)) items.push(incomingEntry(p.row!, e));
    if (incoming.length > MAX_INCOMING) items.push({ label: `More… (${incoming.length - MAX_INCOMING} more referencing tables)`, onSelect: () => setMoreIncoming(p.row!) });
    return items;
  };

  const cellMenu = (r: number, c: number): MenuItem[] => [...editMenu(r, c), ...fkMenu(r, c)];
  const editMenu = (r: number, c: number): MenuItem[] => {
    if (!editable) return [];
    const p = at(r);
    const items: MenuItem[] = [];
    if (canEdit(r, c) && viewRows[r][c] != null) items.push({ label: "Set NULL", onSelect: () => onEdit(r, c, null) });
    if (p.row != null && staged.updates[p.row]?.[names[c]] !== undefined)
      items.push({ label: "Revert cell", onSelect: () => onEdit(r, c, data!.rows[p.row!][c]) });
    if (p.ins != null) items.push({ label: "Remove new row", danger: true, onSelect: () => deleteRow(r) });
    else {
      const deleted = staged.deletes.includes(p.row!);
      items.push({ label: "Duplicate row", onSelect: () => setStaged((s) => addInsert(s, Object.fromEntries(names.map((n, j) => [n, viewRows[r][j]]).filter(([n]) => !pk!.includes(n as string))))) });
      items.push({ label: deleted ? "Restore row" : "Delete row", danger: !deleted, onSelect: () => deleteRow(r) });
    }
    return items;
  };

  const save = async (review = false) => {
    if (!data || !pk || saving) return;
    const edits = toEdits(staged, names, data.rows, pk);
    if (!edits.length) return;
    const dels = staged.deletes.length;
    if (review || dels) {
      const ok = await confirm({
        title: dels ? `Delete ${dels} row${dels > 1 ? "s" : ""}?` : "Review changes",
        message: `${edits.length} change${edits.length > 1 ? "s" : ""} to ${schema}.${table}, saved together in one transaction.`,
        detail: previewSql(client.engine, schema, table, edits),
        action: "Save",
      });
      if (!ok) return;
    }
    setSaving(true);
    setSaveError(undefined);
    try {
      const r = await client.call<{ updated: number; deleted: number; inserted: number }>({ op: "applyEdits", schema, table, edits });
      const updatedRows = Object.keys(staged.updates).map(Number).filter((i) => !staged.deletes.includes(i));
      setStaged(EMPTY_STAGED);
      await load();
      const parts = [r?.updated && `${r.updated} updated`, r?.inserted && `${r.inserted} added`, r?.deleted && `${r.deleted} deleted`].filter(Boolean);
      setSaved({ text: `Saved${parts.length ? ` · ${parts.join(", ")}` : ""}`, rows: updatedRows });
    } catch (e) {
      setSaveError(asApiError(e).message);
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (mod(e) && e.key === "i") {
        e.preventDefault();
        setShowRow(!showRow);
      } else if (mod(e) && !e.shiftKey && e.key === "r") {
        // Also keeps ⌘R from reloading the whole window.
        e.preventDefault();
        if (mode === "data" && !loading) void guard(load);
      } else if (count && mod(e) && e.key === "s") {
        e.preventDefault();
        void save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const totals = pageTotals(offset, data?.rows.length ?? 0, limit, exact?.n ?? data?.total, exact?.n == null && !!data?.estimated);
  const { pageEnd, total, hasNext } = totals;
  const countExactly = async () => {
    setExact({ busy: true });
    try {
      const q = (n: string) => quoteIdent(client.engine, n);
      const r = await client.call<ResultSet>({ op: "query", text: `SELECT count(*) FROM ${q(schema)}.${q(table)}` });
      setExact({ n: Number(r.rows[0]?.[0]) });
    } catch (e) {
      setExact({ error: asApiError(e).message });
    }
  };

  const viewToggle = (
    <div className="seg icon-seg" role="group" aria-label="Table view">
      <button className={mode === "data" ? "on" : ""} onClick={() => setMode("data")} title="Data" aria-label="Data" aria-pressed={mode === "data"}>
        <Rows3 size={13} />
      </button>
      <button className={mode === "structure" ? "on" : ""} onClick={() => setMode("structure")} title="Structure" aria-label="Structure" aria-pressed={mode === "structure"}>
        <TableProperties size={13} />
      </button>
    </div>
  );

  return (
    <div className="doc">
      {dialog}
      {moreIncoming != null && data && onOpenTable && (
        <MoreIncomingKeys
          entries={moreEntries}
          total={incoming.length}
          onClose={() => setMoreIncoming(undefined)}
        />
      )}
      {importing && data && (
        <ImportDialog
          client={client}
          target={{ kind: "table", schema, table, columns: data.columns }}
          onClose={() => setImporting(false)}
          onImported={() => void load()}
        />
      )}
      {mode === "structure" ? (
        <>
          <div className="doc-toolbar compact">
            {viewToggle}
          </div>
          <StructureView client={client} schema={schema} table={table} />
        </>
      ) : (
        <>
          <FilterBar
            columns={columns}
            state={filterState}
            onStateChange={setFilterState}
            error={error}
            leading={viewToggle}
            trailing={
              <>
                {editable && (
                  <button className="icon-btn" onClick={() => (setStaged((s) => addInsert(s)), setSelected(0))} title="Add row" aria-label="Add row">
                    <Plus size={14} />
                  </button>
                )}
                {!client.readOnly && data && !error && (
                  <button className="icon-btn" onClick={() => setImporting(true)} title="Import rows from a CSV or JSON file" aria-label="Import rows">
                    <FileUp size={14} />
                  </button>
                )}
                {data && <ColumnPicker names={names} layout={layout} onChange={setLayout} />}
                <ExportAllButton
                  x={exporter}
                  formats={exportFormats(client)}
                  label="Export table"
                  onExport={(f) => exporter.start({ op: "exportTable", schema, table, ...filters, sort }, f, `${table}${isActive(filters) ? "-filtered" : ""}`, [schema, table])}
                />
                <button className="icon-btn" onClick={() => guard(load)} title={keys("Refresh (⌘R)")} aria-label="Refresh" disabled={loading}>
                  {loading ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
                </button>
              </>
            }
            onApply={(f) =>
              guard(() => {
                setOffset(0);
                setFilters(f);
              })
            }
          />
          <ExportStatus x={exporter} />
          <div className="doc-body">
            <div className="doc-main">
              {error ? (
                isActive(filters) ? (
                  // The filter bar shows the message next to the conditions; don't repeat it here.
                  <div className="status muted page-inset">No rows loaded. Fix the filter above, or clear it.</div>
                ) : (
                  <div className="status error page-inset">{error}</div>
                )
              ) : data ? (
                <DataGrid
                  columns={gridColumns}
                  rows={gridRows}
                  offset={offset}
                  sort={sort}
                  onSort={(s) =>
                    guard(() => {
                      setOffset(0);
                      setSort(s);
                    })
                  }
                  selected={selected}
                  onSelect={setSelected}
                  exportName={`${schema}.${table}`}
                  insertTarget={{
                    engine: client.engine,
                    table: [schema, table],
                    skip: (r, gc) => {
                      const p = at(r);
                      return p.ins != null && !(names[real(gc)] in staged.inserts[p.ins]);
                    },
                  }}
                  widths={widths}
                  onWidths={setWidths}
                  canEdit={editable ? (r, c) => canEdit(r, real(c)) : undefined}
                  onEdit={(r, c, v) => onEdit(r, real(c), v)}
                  onDeleteRow={editable ? deleteRow : undefined}
                  cellMenu={(r, c) => cellMenu(r, real(c))}
                  headerItems={(c) => [{ label: "Hide column", disabled: shown.length === 1, onSelect: () => setLayout((l) => toggle(l, names[real(c)], false)) }]}
                  cellClass={(r, gc) => {
                    const c = real(gc);
                    const p = at(r);
                    if (p.ins != null) return names[c] in staged.inserts[p.ins] ? undefined : "default";
                    if (staged.updates[p.row!]?.[names[c]] !== undefined) return "edited";
                    return fkColumns.has(names[c]) ? "fk" : undefined;
                  }}
                  rowClass={(r) => {
                    const p = at(r);
                    if (p.ins != null) return "inserted";
                    if (staged.deletes.includes(p.row!)) return "deleted";
                    return saved?.rows.includes(p.row!) ? "flash" : undefined;
                  }}
                  onRowNumberClick={() => setShowRow(true)}
                  rowLabel={(r) => (r < nIns ? "+" : String(offset + r - nIns + 1))}
                />
              ) : (
                <GridSkeleton label="Loading rows…" cols={Math.min(Math.max(columns.length, 3), 8)} />
              )}
            </div>
            {data && !error && showRow && (
              <Inspector
                columns={data.columns}
                row={selected != null ? viewRows[selected] : undefined}
                onClose={() => setShowRow(false)}
                canEdit={editable && selected != null ? (c) => canEdit(selected, c) : undefined}
                onEdit={(c, v) => selected != null && onEdit(selected, c, v)}
                engine={client.engine}
                onLoadFull={selected != null && canLoadFull(selected) ? (c) => loadFull(selected, c) : undefined}
                onPrev={selected != null && selected > 0 ? () => setSelected(selected - 1) : undefined}
                onNext={selected != null && selected < viewRows.length - 1 ? () => setSelected(selected + 1) : undefined}
              />
            )}
          </div>
          {saved && !count && (
            <div className="edit-bar saved" role="status">
              {saved.text}
            </div>
          )}
          {(count > 0 || saveError) && (
            <div className="edit-bar" role="status">
              <b>
                {count} unsaved change{count === 1 ? "" : "s"}
              </b>
              {saveError && <span className="err" title={saveError}>{saveError}</span>}
              <span className="spacer" />
              <button className="btn ghost sm" onClick={() => setStaged(EMPTY_STAGED)} disabled={saving || !count}>
                Discard
              </button>
              <button className="btn ghost sm" onClick={() => save(true)} disabled={saving || !count}>
                Review SQL
              </button>
              <button className="btn primary sm" onClick={() => save()} disabled={saving || !count}>
                {saving ? <Loader2 size={12} className="spin" /> : null} Save <Kbd>⌘S</Kbd>
              </button>
            </div>
          )}
          <footer className="statusbar">
            {data && !error && (
              <span>
                {data.rows.length ? `${(offset + 1).toLocaleString()}–${pageEnd.toLocaleString()}` : "0"}
                {total != null && !totals.approx && ` of ${total.toLocaleString()}`}
                {total != null && totals.approx && (
                  <>
                    {" of "}
                    <button className="count-btn" onClick={countExactly} disabled={exact?.busy} title="Planner estimate. Click to count the rows exactly.">
                      ~{total.toLocaleString()}
                      {exact?.busy ? <Loader2 size={11} className="spin" /> : " · count"}
                    </button>
                  </>
                )}
                {exact?.error && <span className="rx-err"> {exact.error}</span>}
                {" · "}
                {data.elapsedMs} ms
              </span>
            )}
            <WriteLock client={client} />
            {data && !error && !client.readOnly && pk && !pk.length && <span className="edit-lock" title="Rows are addressed by primary key">No primary key · read-only</span>}
            <span className="spacer" />
            <button className={`icon-btn sm${showRow ? " on" : ""}`} onClick={() => setShowRow(!showRow)} aria-pressed={showRow} aria-label="Row details" title={keys("Row details (⌘I)")}>
              <PanelRight size={14} />
            </button>
            <select value={limit} onChange={(e) => { const n = Number(e.target.value); guard(() => (setOffset(0), setLimit(n))); }} aria-label="Rows per page">
              {PAGE_SIZES.map((n) => (
                <option key={n} value={n}>
                  {n} / page
                </option>
              ))}
            </select>
            <button className="icon-btn sm" disabled={offset === 0 || loading} onClick={() => guard(() => setOffset(Math.max(0, offset - limit)))} aria-label="Previous page">
              <ChevronLeft size={14} />
            </button>
            <button className="icon-btn sm" disabled={!hasNext || loading} onClick={() => guard(() => setOffset(offset + limit))} aria-label="Next page">
              <ChevronRight size={14} />
            </button>
          </footer>
        </>
      )}
    </div>
  );
}

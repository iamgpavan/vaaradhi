import { WriteLock, GridSkeleton } from "../ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, FileUp, Loader2, PanelRight, Plus, RefreshCw, Rows3, TableProperties } from "lucide-react";
import { asApiError } from "../api";
import type { MenuItem } from "../ContextMenu";
import {
  addInsert, changeCount, dropInsert, EMPTY_STAGED, isBinaryType, looksClipped, previewSql, stageInsertValue, stageUpdate, toEdits, toggleDelete,
  type Cell, type Staged,
} from "../grid/edits";
import { useConfirm } from "../useConfirm";
import { Kbd } from "../ui";
import { DataGrid, type ColumnWidths, type GridColumn, type SortKey } from "../grid/DataGrid";
import { useDraft } from "../useDraft";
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
}

export function TableDoc({ client, schema, table, state, onStateChange, active, onDirtyChange }: Props) {
  const { confirm, dialog } = useConfirm();
  const [mode, setMode] = useState<"data" | "structure">(state?.mode ?? "data");
  // Column widths survive tab switches and remounts (memory only, like drafts).
  const [widths, setWidths] = useDraft<ColumnWidths>(client, `grid:${schema}.${table}`, {});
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
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [showRow, setShowRow] = useInspectorPref();
  /** After a save: a short confirmation and a brief highlight on the rows that were updated. */
  const [saved, setSaved] = useState<{ text: string; rows: number[] }>();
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
      setColumns(r.columns);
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
    const loaded = data.rows.map((r, i) => {
      const u = staged.updates[i];
      return u ? r.map((v, j) => (names[j] in u ? u[names[j]] : v)) : r;
    });
    return [...inserted, ...loaded];
  }, [data, staged, names]);
  /** Grid row → staged insert index, or loaded row index. */
  const at = (r: number) => (r < nIns ? { ins: r } : { row: r - nIns });
  const pkClipped = (row: number) => pk!.some((k) => looksClipped(data!.rows[row][names.indexOf(k)]));

  const canEdit = (r: number, c: number) => {
    if (!editable || isBinaryType(data!.columns[c].type)) return false;
    const p = at(r);
    if (p.ins != null) return true;
    return !staged.deletes.includes(p.row!) && !looksClipped(data!.rows[p.row!][c]) && !pkClipped(p.row!);
  };
  const onEdit = (r: number, c: number, value: Cell) => {
    const p = at(r);
    setStaged((s) => (p.ins != null ? stageInsertValue(s, p.ins, names[c], value) : stageUpdate(s, p.row!, names[c], value, data!.rows[p.row!][c])));
  };
  const deleteRow = (r: number) => {
    if (!editable) return;
    const p = at(r);
    if (p.ins != null) setStaged((s) => dropInsert(s, p.ins!));
    else if (!pkClipped(p.row!)) setStaged((s) => toggleDelete(s, p.row!));
  };
  const cellMenu = (r: number, c: number): MenuItem[] => {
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

  const total = data?.total;
  const pageEnd = offset + (data?.rows.length ?? 0);
  const hasNext = total != null ? pageEnd < total : (data?.rows.length ?? 0) === limit;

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
                <ExportAllButton
                  x={exporter}
                  formats={exportFormats(client)}
                  label="Export table"
                  onExport={(f) => exporter.start({ op: "exportTable", schema, table, ...filters, sort }, f, `${table}${isActive(filters) ? "-filtered" : ""}`)}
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
                  columns={data.columns}
                  rows={viewRows}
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
                  widths={widths}
                  onWidths={setWidths}
                  canEdit={editable ? canEdit : undefined}
                  onEdit={onEdit}
                  onDeleteRow={editable ? deleteRow : undefined}
                  cellMenu={cellMenu}
                  cellClass={(r, c) => {
                    const p = at(r);
                    if (p.ins != null) return names[c] in staged.inserts[p.ins] ? undefined : "default";
                    return staged.updates[p.row!]?.[names[c]] !== undefined ? "edited" : undefined;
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
                {total != null && ` of ${data.estimated ? "~" : ""}${total.toLocaleString()}`}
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

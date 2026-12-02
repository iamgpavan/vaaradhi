import { WriteLock, Loading } from "../ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Loader2, RefreshCw, Rows3, TableProperties } from "lucide-react";
import { asApiError } from "../api";
import { DataGrid, type GridColumn, type SortKey } from "../grid/DataGrid";
import { Inspector } from "../grid/Inspector";
import type { SessionClient } from "../session";
import { FilterBar, type AppliedFilters } from "./FilterBar";
import { EMPTY_FILTER_STATE, isActive, type FilterState } from "./filters";
import { StructureView } from "./StructureView";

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
}

export function TableDoc({ client, schema, table, state, onStateChange }: Props) {
  const [mode, setMode] = useState<"data" | "structure">(state?.mode ?? "data");
  const [data, setData] = useState<Rows>();
  const [columns, setColumns] = useState<GridColumn[]>(state?.columns ?? []);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [sort, setSort] = useState<SortKey[]>(state?.sort ?? []);
  const [filterState, setFilterState] = useState<FilterState>(state?.filter ?? EMPTY_FILTER_STATE);
  const [filters, setFilters] = useState<AppliedFilters>(state?.filter.applied ?? EMPTY_FILTER_STATE.applied);
  const [limit, setLimit] = useState(state?.limit ?? 200);
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<number>();

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const r = await client.call<Rows>({ op: "tableRows", schema, table, ...filters, sort, limit, offset });
      setData(r);
      setColumns(r.columns);
      setSelected(undefined);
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
              <button className="icon-btn" onClick={load} title="Refresh (⌘R)" aria-label="Refresh" disabled={loading}>
                {loading ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
              </button>
            }
            onApply={(f) => {
              setOffset(0);
              setFilters(f);
            }}
          />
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
                  rows={data.rows}
                  offset={offset}
                  sort={sort}
                  onSort={(s) => {
                    setOffset(0);
                    setSort(s);
                  }}
                  selected={selected}
                  onSelect={setSelected}
                  exportName={`${schema}.${table}`}
                />
              ) : (
                <Loading label="Loading rows…" />
              )}
            </div>
            {data && !error && selected != null && data.rows[selected] && (
              <Inspector columns={data.columns} row={data.rows[selected]} onClose={() => setSelected(undefined)} />
            )}
          </div>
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
            <span className="spacer" />
            <select value={limit} onChange={(e) => (setOffset(0), setLimit(Number(e.target.value)))} aria-label="Rows per page">
              {PAGE_SIZES.map((n) => (
                <option key={n} value={n}>
                  {n} / page
                </option>
              ))}
            </select>
            <button className="icon-btn sm" disabled={offset === 0 || loading} onClick={() => setOffset(Math.max(0, offset - limit))} aria-label="Previous page">
              <ChevronLeft size={14} />
            </button>
            <button className="icon-btn sm" disabled={!hasNext || loading} onClick={() => setOffset(offset + limit)} aria-label="Next page">
              <ChevronRight size={14} />
            </button>
          </footer>
        </>
      )}
    </div>
  );
}

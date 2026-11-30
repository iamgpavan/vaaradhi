import { ReadOnlyTag } from "../ui";
import { useCallback, useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, Loader2, RefreshCw } from "lucide-react";
import { asApiError } from "../api";
import { DataGrid, type GridColumn, type SortKey } from "../grid/DataGrid";
import { Inspector } from "../grid/Inspector";
import type { SessionClient } from "../session";
import { FilterBar, type AppliedFilters } from "./FilterBar";
import { StructureView } from "./StructureView";

interface Rows {
  columns: GridColumn[];
  rows: (string | null)[][];
  total: number | null;
  estimated: boolean;
  elapsedMs: number;
}

const PAGE_SIZES = [100, 200, 500, 1000];

export function TableDoc({ client, schema, table }: { client: SessionClient; schema: string; table: string }) {
  const [mode, setMode] = useState<"data" | "structure">("data");
  const [data, setData] = useState<Rows>();
  const [columns, setColumns] = useState<GridColumn[]>([]);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [sort, setSort] = useState<SortKey[]>([]);
  const [filters, setFilters] = useState<AppliedFilters>({ filters: [], any: false });
  const [limit, setLimit] = useState(200);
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
    } finally {
      setLoading(false);
    }
  }, [client, schema, table, filters, sort, limit, offset]);

  useEffect(() => {
    if (mode === "data") load();
  }, [load, mode]);

  const total = data?.total;
  const pageEnd = offset + (data?.rows.length ?? 0);
  const hasNext = total != null ? pageEnd < total : (data?.rows.length ?? 0) === limit;

  return (
    <div className="doc">
      <div className="doc-toolbar">
        <div className="seg">
          <button className={mode === "data" ? "on" : ""} onClick={() => setMode("data")}>
            Data
          </button>
          <button className={mode === "structure" ? "on" : ""} onClick={() => setMode("structure")}>
            Structure
          </button>
        </div>
        <span className="doc-title mono">
          {schema}.<b>{table}</b>
        </span>
        <span className="spacer" />
        {mode === "data" && (
          <button className="icon-btn" onClick={load} title="Refresh (⌘R)" disabled={loading}>
            {loading ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
          </button>
        )}
      </div>

      {mode === "structure" ? (
        <StructureView client={client} schema={schema} table={table} />
      ) : (
        <>
          <FilterBar
            columns={columns}
            onApply={(f) => {
              setOffset(0);
              setFilters(f);
            }}
          />
          <div className="doc-body">
            <div className="doc-main">
              {error ? (
                <div className="status error page-inset">{error}</div>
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
                />
              ) : (
                <div className="result-empty">
                  <Loader2 size={14} className="spin" />
                </div>
              )}
            </div>
            {data && selected != null && data.rows[selected] && (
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
            {client.readOnly && <ReadOnlyTag />}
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

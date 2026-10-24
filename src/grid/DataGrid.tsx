import { useMemo, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp } from "lucide-react";
import { columnWidth, MIN_COL, shortType } from "./columns";

export interface GridColumn {
  name: string;
  type?: string;
}

export interface SortKey {
  column: string;
  desc: boolean;
}

interface Props {
  columns: GridColumn[];
  rows: (string | null)[][];
  /** Row number of the first row (for pagination). */
  offset?: number;
  sort?: SortKey[];
  onSort?: (next: SortKey[]) => void;
  selected?: number;
  onSelect?: (index: number) => void;
}

const ROW_H = 28;

/** Virtualised, sortable, resizable grid. Renders only visible rows. */
export function DataGrid({ columns, rows, offset = 0, sort = [], onSort, selected, onSelect }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [widths, setWidths] = useState<Record<string, number>>({});
  // Sized from header and content; a manual resize overrides, double-click the edge to refit.
  const autoWidths = useMemo(() => columns.map((c, i) => columnWidth(c.name, c.type, rows.slice(0, 50).map((r) => r[i]))), [columns, rows]);
  const colWidths = columns.map((c, i) => widths[c.name] ?? autoWidths[i]);
  const numWidth = Math.max(44, String(offset + rows.length).length * 8 + 20);
  const total = numWidth + colWidths.reduce((a, b) => a + b, 0);

  const virt = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    overscan: 12,
  });

  const clickHeader = (e: MouseEvent, name: string) => {
    if (!onSort) return;
    const cur = sort.find((s) => s.column === name);
    // none → asc → desc → none. Shift adds a secondary sort.
    const nextFor = cur ? (cur.desc ? null : { column: name, desc: true }) : { column: name, desc: false };
    if (e.shiftKey) {
      const rest = sort.filter((s) => s.column !== name);
      onSort(nextFor ? [...rest, nextFor] : rest);
    } else {
      onSort(nextFor ? [nextFor] : []);
    }
  };

  // Pointer capture keeps the drag even when the pointer leaves the handle or the window.
  const startResize = (e: PointerEvent<HTMLSpanElement>, name: string, start: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget;
    el.setPointerCapture?.(e.pointerId);
    const x0 = e.clientX;
    document.body.classList.add("resizing");
    const move = (ev: globalThis.PointerEvent) => setWidths((w) => ({ ...w, [name]: Math.max(MIN_COL, start + ev.clientX - x0) }));
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      document.body.classList.remove("resizing");
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };

  return (
    <div className="dg" ref={scrollRef}>
      <div className="dg-inner" style={{ width: total, height: virt.getTotalSize() + ROW_H }}>
        <div className="dg-head" style={{ width: total }}>
          <div className="dg-cell dg-num" style={{ width: numWidth }} />
          {columns.map((c, i) => {
            const s = sort.findIndex((k) => k.column === c.name);
            return (
              <div
                key={c.name + i}
                className={`dg-cell dg-th ${onSort ? "sortable" : ""}`}
                style={{ width: colWidths[i] }}
                onClick={(e) => clickHeader(e, c.name)}
                title={c.type ? `${c.name} · ${c.type}` : c.name}
              >
                <span className="dg-th-name">{c.name}</span>
                {c.type && <span className="dg-th-type">{shortType(c.type)}</span>}
                {s >= 0 && (
                  <span className="dg-sort">
                    {sort[s].desc ? <ArrowDown size={11} /> : <ArrowUp size={11} />}
                    {sort.length > 1 && <sub>{s + 1}</sub>}
                  </span>
                )}
                <span
                  className="dg-resize"
                  onPointerDown={(e) => startResize(e, c.name, colWidths[i])}
                  onClick={(e) => e.stopPropagation()}
                  onDoubleClick={() => setWidths(({ [c.name]: _, ...rest }) => rest)}
                  title="Drag to resize, double-click to fit"
                />
              </div>
            );
          })}
        </div>
        {virt.getVirtualItems().map((v) => {
          const row = rows[v.index];
          return (
            <div
              key={v.key}
              className={`dg-row ${selected === v.index ? "selected" : ""}`}
              style={{ transform: `translateY(${v.start + ROW_H}px)`, width: total }}
              onClick={() => onSelect?.(v.index)}
            >
              <div className="dg-cell dg-num" style={{ width: numWidth }}>
                {offset + v.index + 1}
              </div>
              {row.map((val, i) => (
                <div key={i} className={`dg-cell ${val == null ? "null" : ""}`} style={{ width: colWidths[i] }}>
                  {val ?? "NULL"}
                </div>
              ))}
            </div>
          );
        })}
      </div>
      {rows.length === 0 && <div className="dg-empty">No rows</div>}
    </div>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp } from "lucide-react";
import { columnKind, columnWidth, inferKind, MAX_COL, MIN_COL, shortType } from "./columns";
import { api, asApiError } from "../api";
import { ContextMenu, type MenuItem } from "../ContextMenu";
import { copyText, toCsv, toJson, toMarkdown, toSqlInsert, toTsv } from "./copy";
import { mod } from "../platform";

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
  /** Base file name for exports, e.g. "public.users". */
  exportName?: string;
  /** Extra right-click actions for a cell (e.g. editing). */
  cellMenu?: (row: number, col: number) => MenuItem[];
  /** Editing: a cell opens an inline editor on double-click or Enter when this allows it. */
  canEdit?: (row: number, col: number) => boolean;
  onEdit?: (row: number, col: number, value: string | null) => void;
  /** Delete/Backspace on the selected row. */
  onDeleteRow?: (row: number) => void;
  /** Extra classes for staged state (edited cells, deleted or new rows). */
  cellClass?: (row: number, col: number) => string | undefined;
  /** The table "Copy as SQL INSERT" names (SQL results); without it the items are hidden. */
  insertTarget?: {
    engine: string;
    table: string[];
    /** Leave this cell's column out of the row's INSERT (a new row's unset column: use the default). */
    skip?: (row: number, col: number) => boolean;
  };
  /** Extra header menu items (after Fit / Reset widths). */
  headerItems?: (col: number) => MenuItem[];
  rowClass?: (row: number) => string | undefined;
  /** Row number column text; defaults to the position in the table. */
  rowLabel?: (row: number) => string | undefined;
  /** Click on a row's number (opens the row panel). */
  onRowNumberClick?: (row: number) => void;
  /** Manual column widths by name. Pass both to keep them across remounts (e.g. in a draft). */
  widths?: ColumnWidths;
  onWidths?: (next: ColumnWidths) => void;
}

export type ColumnWidths = Record<string, number>;

interface Editing {
  row: number;
  col: number;
  value: string;
  /** Typed into: an untouched editor on a NULL cell must not turn it into "". */
  dirty: boolean;
}

const ROW_H = 28;

/** Virtualised, sortable, resizable grid. Renders only visible rows. */
export function DataGrid({ columns, rows, offset = 0, sort = [], onSort, selected, onSelect, exportName = "results", cellMenu, canEdit, onEdit, onDeleteRow, cellClass, rowClass, rowLabel, onRowNumberClick, widths: shared, onWidths, headerItems, insertTarget }: Props) {
  const [editing, setEditing] = useState<Editing>();
  const startEdit = (row: number, col: number, initial?: string) => {
    if (!canEdit?.(row, col)) return false;
    setCell({ row, col });
    setEditing({ row, col, value: initial ?? rows[row][col] ?? "", dirty: initial != null });
    return true;
  };
  const commitEdit = (next?: { row: number; col: number }) => {
    if (editing?.dirty) onEdit?.(editing.row, editing.col, editing.value);
    setEditing(undefined);
    if (next) startEdit(next.row, next.col);
    else scrollRef.current?.focus();
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  const [cell, setCell] = useState<{ row: number; col: number }>();
  const [menu, setMenu] = useState<{ row: number; col: number; x: number; y: number }>();
  const closeMenu = useCallback(() => setMenu(undefined), []);
  const [headMenu, setHeadMenu] = useState<{ col: number; x: number; y: number }>();
  const closeHeadMenu = useCallback(() => setHeadMenu(undefined), []);
  // Short-lived note for copy/export outcomes.
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const noticeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const onNotice = (text: string, error?: boolean) => {
    clearTimeout(noticeTimer.current);
    setNotice({ text, error });
    noticeTimer.current = setTimeout(() => setNotice(undefined), error ? 6000 : 2500);
  };
  useEffect(() => () => clearTimeout(noticeTimer.current), []);
  const names = columns.map((c) => c.name);
  /** Width key per column: its name, numbered for repeats (`SELECT a.id, b.id`). */
  const keys = useMemo(() => {
    const seenNames = new Map<string, number>();
    return columns.map((c) => {
      const n = seenNames.get(c.name) ?? 0;
      seenNames.set(c.name, n + 1);
      return n ? `${c.name}#${n}` : c.name;
    });
  }, [columns]);
  // One kind per column, worked out once per result (query results have no types: sample the values).
  const kinds = useMemo(() => columns.map((c, i) => columnKind(c.type) ?? inferKind(rows.slice(0, 200).map((r) => r[i]))), [columns, rows]);

  const copy = (text: string, what: string) =>
    copyText(text).then(
      () => onNotice(`Copied ${what}`),
      () => onNotice("Clipboard not available", true),
    );
  const save = (ext: "csv" | "json" | "md" | "sql") => {
    const text = ext === "csv"
      ? toCsv(names, rows)
      : ext === "json"
      ? toJson(names, rows)
      : ext === "md"
      ? toMarkdown(names, rows)
      : toSqlInsert(insertTarget!.engine, insertTarget!.table, columns.map((c) => c.name), rows);
    api.exportFile(`${exportName}.${ext}`, new TextEncoder().encode(text)).then(
      (path) => onNotice(`Saved ${rows.length.toLocaleString()} rows to ${path}`),
      (e) => onNotice(asApiError(e).message, true),
    );
  };
  // The table's own column names (not the de-duplicated display keys).
  const insert = (at: number[]) =>
    toSqlInsert(insertTarget!.engine, insertTarget!.table, columns.map((c) => c.name), at.map((r) => rows[r]), insertTarget!.skip && ((i, c) => insertTarget!.skip!(at[i], c)));
  const plural = (n: number) => `${n.toLocaleString()} row${n === 1 ? "" : "s"}`;

  const menuItems = (row: number, col: number): MenuItem[] => [
    { label: "Copy cell", onSelect: () => copy(rows[row][col] ?? "NULL", "cell") },
    { label: "Copy row", onSelect: () => copy(toTsv(names, [rows[row]], false), "row") },
    { label: "Copy row as JSON", onSelect: () => copy(JSON.stringify(Object.fromEntries(names.map((c, i) => [c, rows[row][i] ?? null])), null, 2), "row as JSON") },
    { label: `Copy column “${names[col]}”`, onSelect: () => copy(rows.map((r) => r[col] ?? "").join("\n"), "column") },
    { label: "Copy all as CSV", onSelect: () => copy(toCsv(names, rows), plural(rows.length)) },
    { label: "Copy all as JSON", onSelect: () => copy(toJson(names, rows), plural(rows.length)) },
    { label: "Copy all as Markdown", onSelect: () => copy(toMarkdown(names, rows), plural(rows.length)) },
    ...(insertTarget
      ? [
          { label: "Copy row as SQL INSERT", onSelect: () => copy(insert([row]), "row as INSERT") },
          { label: "Copy all as SQL INSERT", onSelect: () => copy(insert(rows.map((_, r) => r)), plural(rows.length)) },
        ]
      : []),
    { label: "Export CSV to Downloads", onSelect: () => save("csv") },
    { label: "Export JSON to Downloads", onSelect: () => save("json") },
    { label: "Export Markdown to Downloads", onSelect: () => save("md") },
    ...(insertTarget
      ? [
          { label: "Export SQL INSERT to Downloads", onSelect: () => save("sql") },
        ]
      : []),
    ...(cellMenu?.(row, col) ?? []),
  ];

  // ⌘C copies the selected row unless the user selected text themselves.
  /** Move the focused cell, keeping it in view. */
  const moveTo = (row: number, col: number) => {
    const r = Math.max(0, Math.min(rows.length - 1, row));
    const c = Math.max(0, Math.min(columns.length - 1, col));
    setCell({ row: r, col: c });
    onSelect?.(r);
    virt.scrollToIndex(r, { align: "auto" });
    const el = scrollRef.current;
    if (el) {
      const left = numWidth + colWidths.slice(0, c).reduce((a, b) => a + b, 0);
      const right = left + colWidths[c];
      if (left - numWidth < el.scrollLeft) el.scrollLeft = left - numWidth;
      else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = right - el.clientWidth;
    }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (editing || !rows.length || !columns.length) return;
    const page = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? ROW_H * 10) / ROW_H) - 1);
    const at = cell ?? { row: selected ?? 0, col: 0 };
    const nav: Record<string, () => void> = {
      ArrowDown: () => moveTo(cell ? at.row + 1 : at.row, at.col),
      ArrowUp: () => moveTo(at.row - 1, at.col),
      ArrowRight: () => moveTo(at.row, cell ? at.col + 1 : 0),
      ArrowLeft: () => moveTo(at.row, at.col - 1),
      PageDown: () => moveTo(at.row + page, at.col),
      PageUp: () => moveTo(at.row - page, at.col),
      Home: () => (mod(e) ? moveTo(0, 0) : moveTo(at.row, 0)),
      End: () => (mod(e) ? moveTo(rows.length - 1, columns.length - 1) : moveTo(at.row, columns.length - 1)),
    };
    if (nav[e.key] && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      return nav[e.key]();
    }
    if (selected == null || !rows[selected]) return;
    if (e.key === "Enter" && cell && cell.row === selected && startEdit(cell.row, cell.col)) return e.preventDefault();
    if ((e.key === "Delete" || e.key === "Backspace") && onDeleteRow) {
      e.preventDefault();
      return onDeleteRow(selected);
    }
    if (!(mod(e) && e.key === "c")) return;
    if (window.getSelection()?.toString()) return;
    e.preventDefault();
    if (cell && cell.row === selected) copy(rows[selected][cell.col] ?? "NULL", "cell");
    else copy(toTsv(names, [rows[selected]], false), "row");
  };
  // Manual widths: owned by the caller when it passes them, else kept here.
  const [ownWidths, setOwnWidths] = useState<ColumnWidths>({});
  const widths = shared && onWidths ? shared : ownWidths;
  const widthsRef = useRef(widths);
  widthsRef.current = widths;
  const setWidths = (update: (w: ColumnWidths) => ColumnWidths) => {
    const next = update(widthsRef.current);
    widthsRef.current = next;
    if (shared && onWidths) onWidths(next);
    else setOwnWidths(next);
  };
  const fitWidth = (i: number) => columnWidth(columns[i].name, columns[i].type, rows.slice(0, 50).map((r) => r[i]));
  /** Explicit fit: the rows on screen, up to most of the grid's width. */
  const fitShown = (i: number) => {
    const shown = virt.getVirtualItems().map((v) => rows[v.index]?.[i] ?? null);
    const max = Math.max(MAX_COL, (scrollRef.current?.clientWidth ?? 0) - 80);
    return columnWidth(columns[i].name, columns[i].type, shown.length ? shown : rows.slice(0, 50).map((r) => r[i]), shown.length || 50, max);
  };
  // Live width while dragging a column edge; committed (and saved) on release.
  const [drag, setDrag] = useState<{ key: string; w: number }>();
  // Sized from header and content. Auto widths only grow while the grid lives, so paging
  // never makes columns jump narrower; a manual resize overrides, double-click the edge to fit.
  const seen = useRef(new Map<string, number>());
  const [epoch, setEpoch] = useState(0); // bumped by "Reset widths" to refit from the rows shown
  const autoWidths = useMemo(
    () =>
      columns.map((c, i) => {
        const id = `${c.name}\u0000${c.type ?? ""}`;
        const w = Math.max(fitWidth(i), seen.current.get(id) ?? 0);
        seen.current.set(id, w);
        return w;
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [columns, rows, epoch],
  );
  const colWidths = columns.map((_, i) => (drag?.key === keys[i] ? drag.w : (widths[keys[i]] ?? autoWidths[i])));
  const headItems = (col: number): MenuItem[] => [
    { label: "Fit column", onSelect: () => setWidths((w) => ({ ...w, [keys[col]]: fitShown(col) })) },
    { label: "Fit all columns", onSelect: () => setWidths(() => Object.fromEntries(columns.map((_, i) => [keys[i], fitShown(i)]))) },
    {
      label: "Reset widths",
      onSelect: () => {
        seen.current.clear();
        setEpoch((e) => e + 1);
        setWidths(() => ({}));
      },
    },
    ...(headerItems?.(col) ?? []),
  ];
  const numWidth = Math.max(44, String(offset + rows.length).length * 8 + 20);
  const total = numWidth + colWidths.reduce((a, b) => a + b, 0);

  const virt = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    overscan: 12,
  });
  // A selection made outside the grid (the row panel's prev/next) scrolls into view.
  useEffect(() => {
    if (selected != null && selected < rows.length) virt.scrollToIndex?.(selected, { align: "auto" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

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
  const startResize = (e: PointerEvent<HTMLSpanElement>, key: string, start: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget;
    el.setPointerCapture?.(e.pointerId);
    const x0 = e.clientX;
    document.body.classList.add("resizing");
    let w = start;
    // Only this grid re-renders while dragging; the width is saved once, on release.
    const move = (ev: globalThis.PointerEvent) => {
      w = Math.max(MIN_COL, start + ev.clientX - x0);
      setDrag({ key, w });
    };
    const up = () => {
      setDrag(undefined);
      if (w !== start) setWidths((ws) => ({ ...ws, [key]: w }));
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
    <div className="dg" ref={scrollRef} tabIndex={0} role="grid" aria-rowcount={rows.length + 1} aria-colcount={columns.length} aria-label={exportName} onKeyDown={onKeyDown}>
      <div className="dg-inner" style={{ width: total, height: virt.getTotalSize() + ROW_H }}>
        <div className="dg-head" role="row" aria-rowindex={1} style={{ width: total }}>
          <div className="dg-cell dg-num" style={{ width: numWidth }} />
          {columns.map((c, i) => {
            const s = sort.findIndex((k) => k.column === c.name);
            return (
              <div
                key={c.name + i}
                role="columnheader"
                aria-sort={s < 0 ? undefined : sort[s].desc ? "descending" : "ascending"}
                tabIndex={onSort ? 0 : undefined}
                onKeyDown={
                  onSort &&
                  ((e) => {
                    if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
                    e.preventDefault();
                    clickHeader(e as unknown as MouseEvent, c.name);
                  })
                }
                className={`dg-cell dg-th ${onSort ? "sortable" : ""}`}
                style={{ width: colWidths[i] }}
                onClick={(e) => clickHeader(e, c.name)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setHeadMenu({ col: i, x: e.clientX, y: e.clientY });
                }}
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
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={`Resize ${c.name}`}
                  aria-valuenow={Math.round(colWidths[i])}
                  tabIndex={0}
                  onPointerDown={(e) => startResize(e, keys[i], colWidths[i])}
                  onClick={(e) => e.stopPropagation()}
                  onDoubleClick={() => setWidths((w) => ({ ...w, [keys[i]]: fitShown(i) }))}
                  onKeyDown={(e) => {
                    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                    e.preventDefault();
                    e.stopPropagation();
                    const step = (e.shiftKey ? 40 : 10) * (e.key === "ArrowLeft" ? -1 : 1);
                    setWidths((w) => ({ ...w, [keys[i]]: Math.max(MIN_COL, colWidths[i] + step) }));
                  }}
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
              role="row"
              aria-rowindex={v.index + 2}
              aria-selected={selected === v.index}
              className={`dg-row ${v.index % 2 ? "odd" : ""} ${selected === v.index ? "selected" : ""} ${rowClass?.(v.index) ?? ""}`}
              style={{ transform: `translateY(${v.start + ROW_H}px)`, width: total }}
              onClick={() => onSelect?.(v.index)}
            >
              <div
                className={`dg-cell dg-num${onRowNumberClick ? " clickable" : ""}`}
                style={{ width: numWidth }}
                title={onRowNumberClick ? "Show row details" : undefined}
                onClick={onRowNumberClick && (() => onRowNumberClick(v.index))}
              >
                {rowLabel?.(v.index) ?? offset + v.index + 1}
              </div>
              {row.map((val, i) => (
                <div
                  key={i}
                  role="gridcell"
                  aria-colindex={i + 1}
                  className={`dg-cell ${val == null ? "null" : `k-${kinds[i]}`} ${cell?.row === v.index && cell.col === i ? "focus" : ""} ${cellClass?.(v.index, i) ?? ""} ${canEdit?.(v.index, i) ? "editable" : ""} ${editing?.row === v.index && editing.col === i ? "editing" : ""}`}
                  style={{ width: colWidths[i] }}
                  onMouseDown={(e) => {
                    // The second click of a double-click would select the cell's text before the editor opens.
                    if (e.detail > 1 && canEdit?.(v.index, i)) e.preventDefault();
                  }}
                  onClick={() => setCell({ row: v.index, col: i })}
                  onDoubleClick={() => startEdit(v.index, i)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setCell({ row: v.index, col: i });
                    onSelect?.(v.index);
                    setMenu({ row: v.index, col: i, x: e.clientX, y: e.clientY });
                  }}
                >
                  {editing && editing.row === v.index && editing.col === i ? (
                    // A textarea, not an input: inputs strip newlines, which silently
                    // flattened multi-line text and JSON values.
                    <textarea
                      className="dg-input"
                      rows={1}
                      style={{ height: Math.min(editing.value.split("\n").length, 8) * 18 + 12 }}
                      autoFocus
                      onFocus={(e) => e.currentTarget.select()}
                      aria-label={`Edit ${columns[i].name}`}
                      value={editing.value}
                      placeholder={val == null ? "NULL" : undefined}
                      spellCheck={false}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onChange={(e) => setEditing({ ...editing, value: e.target.value, dirty: true })}
                      onBlur={() => commitEdit()}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === "Enter" && (e.shiftKey || e.altKey)) return; // newline
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitEdit();
                        }
                        else if (e.key === "Escape") {
                          setEditing(undefined);
                          scrollRef.current?.focus();
                        } else if (e.key === "Tab") {
                          e.preventDefault();
                          const step = e.shiftKey ? -1 : 1;
                          let j = i + step;
                          while (j >= 0 && j < columns.length && !canEdit?.(v.index, j)) j += step;
                          commitEdit(j >= 0 && j < columns.length ? { row: v.index, col: j } : undefined);
                        }
                      }}
                    />
                  ) : val == null ? (
                    <span className="dg-null">NULL</span>
                  ) : kinds[i] === "bool" && (val === "true" || val === "false" || val === "t" || val === "f") ? (
                    <span className={`dg-bool ${val[0] === "t" ? "on" : "off"}`}>{val}</span>
                  ) : val.length > 40 ? (
                    <span title={val.length > 2000 ? val.slice(0, 2000) + "…" : val}>{val}</span>
                  ) : (
                    val
                  )}
                </div>
              ))}
            </div>
          );
        })}
      </div>
      {rows.length === 0 && <div className="dg-empty">No rows</div>}
      {notice && (
        <div className={`dg-notice${notice.error ? " error" : ""}`} role="status">
          {notice.text}
        </div>
      )}
      {headMenu && columns[headMenu.col] && <ContextMenu x={headMenu.x} y={headMenu.y} title={columns[headMenu.col].name} items={headItems(headMenu.col)} onClose={closeHeadMenu} />}
      {menu && rows[menu.row] && <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.row, menu.col)} onClose={closeMenu} />}
    </div>
  );
}

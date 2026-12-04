import { useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Pencil, Trash2, Undo2 } from "lucide-react";
import type { MenuItem } from "../ContextMenu";
import { DataGrid, type ColumnWidths, type SortKey } from "../grid/DataGrid";
import { Inspector, useInspectorPref } from "../grid/Inspector";
import { DocCard } from "../mongo/JsonTree";
import { documentsToGrid } from "../mongo/mongoFilter";
import type { Doc } from "./mongoTypes";

export type DocsLayout = "table" | "json" | "tree";

/** What the documents view needs to edit (Documents only; pipeline output is read-only). */
export interface DocsEditing {
  stateOf: (i: number) => "edited" | "deleted" | "inserted" | undefined;
  isEdited: (i: number, field: string) => boolean;
  canEditField: (i: number, field: string) => boolean;
  editText: (i: number, field: string, text: string) => void;
  setField: (i: number, field: string, value: unknown) => void;
  openEditor: (i: number) => void;
  toggleDelete: (i: number) => void;
  duplicate: (i: number) => void;
  label: (i: number) => string;
}

export function DocsView({ docs, view, sort, onSort, editing, widths }: { docs: Doc[]; view: DocsLayout; sort?: SortKey[]; onSort?: (s: SortKey[]) => void; editing?: DocsEditing; widths?: [ColumnWidths, (w: ColumnWidths) => void] }) {
  const [selected, setSelected] = useState<number>();
  const [showRow, setShowRow] = useInspectorPref();
  const grid = useMemo(() => documentsToGrid(docs), [docs]);
  // Stable card keys, so open/closed state stays with its document when new ones
  // are staged at the top: `_id` where present (numbered if a pipeline repeats it).
  const keys = useMemo(() => {
    const seen = new Map<string, number>();
    let fresh = 0;
    return docs.map((d) => {
      if (d._id === undefined) return `new:${fresh++}`;
      const id = `id:${JSON.stringify(d._id)}`;
      const n = seen.get(id) ?? 0;
      seen.set(id, n + 1);
      return n ? `${id}#${n}` : id;
    });
  }, [docs]);
  // Cards are virtualised (a page can hold 1000 documents); which are collapsed is kept here.
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const cardsRef = useRef<HTMLDivElement>(null);
  const cards = useVirtualizer({
    count: view === "table" ? 0 : docs.length,
    getScrollElement: () => cardsRef.current,
    estimateSize: () => 160,
    overscan: 6,
    getItemKey: (i) => keys[i] ?? i,
  });
  const name = (c: number) => grid.columns[c].name;
  const cellMenu = (r: number, c: number): MenuItem[] => {
    if (!editing) return [];
    const st = editing.stateOf(r);
    const items: MenuItem[] = [];
    if (editing.canEditField(r, name(c))) {
      items.push({ label: "Set null", onSelect: () => editing.setField(r, name(c), null) });
      if (name(c) in docs[r]) items.push({ label: `Remove field “${name(c)}”`, onSelect: () => editing.setField(r, name(c), undefined) });
    }
    if (st !== "deleted") items.push({ label: "Edit document…", onSelect: () => editing.openEditor(r) });
    items.push({ label: "Duplicate document", onSelect: () => editing.duplicate(r) });
    items.push({ label: st === "inserted" ? "Remove new document" : st === "deleted" ? "Restore document" : "Delete document", danger: st !== "deleted", onSelect: () => editing.toggleDelete(r) });
    return items;
  };
  return (
    <div className="doc-body">
      <div className="doc-main">
        {docs.length === 0 ? (
          <div className="result-empty muted">No documents match</div>
        ) : view === "table" ? (
          <DataGrid
            columns={grid.columns}
            rows={grid.rows}
            selected={selected}
            onSelect={setSelected}
            sort={sort}
            onSort={onSort}
            onRowNumberClick={() => setShowRow(true)}
            exportName="documents"
            widths={widths?.[0]}
            onWidths={widths?.[1]}
            canEdit={editing && ((r, c) => editing.canEditField(r, name(c)))}
            onEdit={editing && ((r, c, text) => (text === null ? editing.setField(r, name(c), null) : editing.editText(r, name(c), text)))}
            onDeleteRow={editing?.toggleDelete}
            cellMenu={editing ? cellMenu : undefined}
            cellClass={editing && ((r, c) => (editing.isEdited(r, name(c)) ? "edited" : undefined))}
            rowClass={editing && ((r) => editing.stateOf(r))}
            rowLabel={editing?.label}
          />
        ) : (
          <div className="docs" ref={cardsRef}>
            <div className="docs-inner" style={{ height: cards.getTotalSize() }}>
            {cards.getVirtualItems().map((v) => {
              const i = v.index;
              const d = docs[i];
              const st = editing?.stateOf(i);
              const k = keys[i];
              return (
                <div key={v.key} ref={cards.measureElement} data-index={i} className="docs-slot" style={{ transform: `translateY(${v.start}px)` }}>
                <DocCard
                  doc={d}
                  open={!closed.has(k)}
                  onToggle={() =>
                    setClosed((c) => {
                      const n = new Set(c);
                      if (!n.delete(k)) n.add(k);
                      return n;
                    })
                  }
                  index={i}
                  mode={view === "json" ? "json" : "tree"}
                  state={st}
                  label={editing?.label(i)}
                  actions={
                    editing && [
                      ...(st !== "deleted" ? [{ label: "Edit", icon: <Pencil size={12} />, onClick: () => editing.openEditor(i) }] : []),
                      { label: st === "deleted" ? "Restore" : st === "inserted" ? "Remove" : "Delete", icon: st === "deleted" ? <Undo2 size={12} /> : <Trash2 size={12} />, onClick: () => editing.toggleDelete(i) },
                    ]
                  }
                />
                </div>
              );
            })}
            </div>
          </div>
        )}
      </div>
      {view === "table" && showRow && docs.length > 0 && (
        <Inspector columns={grid.columns} row={selected != null ? grid.rows[selected] : undefined} onClose={() => setShowRow(false)} />
      )}
    </div>
  );
}

export function LayoutSwitch({ value, onChange }: { value: DocsLayout; onChange: (v: DocsLayout) => void }) {
  return (
    <div className="seg small" role="group" aria-label="Layout">
      {(["table", "json", "tree"] as const).map((v) => (
        <button key={v} className={value === v ? "on" : ""} onClick={() => onChange(v)} aria-pressed={value === v}>
          {LAYOUT_LABEL[v]}
        </button>
      ))}
    </div>
  );
}

const LAYOUT_LABEL: Record<DocsLayout, string> = { table: "Table", json: "JSON", tree: "Tree" };

import { ArrowDown, ArrowUp, Columns3 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { arrange, DEFAULT_LAYOUT, move, toggle, type ColumnLayout } from "./columnLayout";

interface Props {
  names: string[];
  layout: ColumnLayout;
  onChange: (next: ColumnLayout) => void;
}

/** Toolbar button with a popover to show, hide and reorder a table's columns. */
export function ColumnPicker({ names, layout, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [drag, setDrag] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const hidden = useMemo(() => new Set(layout.hidden.filter((n) => names.includes(n))), [layout.hidden, names]);
  const order = useMemo(() => arrange(names, { order: layout.order, hidden: [] }).map((i) => names[i]), [names, layout.order]);
  const shown = names.length - hidden.size;
  const moved = order.some((n, i) => n !== names[i]);

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && (e.stopPropagation(), setOpen(false));
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key, true);
    };
  }, [open]);

  const needle = q.trim().toLowerCase();
  const list = needle ? order.filter((n) => n.toLowerCase().includes(needle)) : order;

  const drop = (source: string | null, target: string) => {
    if (!source || source === target) return;
    const from = order.indexOf(source);
    const to = order.indexOf(target);
    if (from < 0 || to < 0) return;
    onChange(move(names, layout, source, to - from));
    setDrag(null);
  };

  return (
    <div className="col-picker" ref={ref}>
      <button
        className={`icon-btn ${hidden.size || moved ? "on" : ""}`}
        onClick={() => setOpen((o) => !o)}
        title={hidden.size ? `Columns (${hidden.size} hidden)` : "Columns"}
        aria-label="Columns"
        aria-expanded={open}
      >
        <Columns3 size={14} />
        {hidden.size > 0 && <span className="col-picker-count">{hidden.size}</span>}
      </button>
      {open && (
        <div className="col-picker-pop" role="dialog" aria-label="Columns">
          {names.length > 8 && <input className="col-picker-find" placeholder="Find column" value={q} onChange={(e) => setQ(e.target.value)} autoFocus aria-label="Find column" />}
          <ul>
            {list.map((n) => {
              const i = order.indexOf(n);
              const on = !hidden.has(n);
              return (
                <li
                  key={n}
                  className={drag === n ? "dragging" : undefined}
                  draggable
                  onDragStart={(e) => {
                    setDrag(n);
                    e.dataTransfer?.setData("text/plain", n);
                    if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                  }}
                  onDragEnd={() => setDrag(null)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    drop(e.dataTransfer?.getData("text/plain") || drag, n);
                  }}
                >
                  <label title={n}>
                    <input type="checkbox" checked={on} disabled={on && shown === 1} onChange={(e) => onChange(toggle(layout, n, e.target.checked))} />
                    <span>{n}</span>
                  </label>
                  <button className="icon-btn" disabled={i === 0} onClick={() => onChange(move(names, layout, n, -1))} aria-label={`Move ${n} left`} title="Move left">
                    <ArrowUp size={12} />
                  </button>
                  <button className="icon-btn" disabled={i === order.length - 1} onClick={() => onChange(move(names, layout, n, 1))} aria-label={`Move ${n} right`} title="Move right">
                    <ArrowDown size={12} />
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="col-picker-foot">
            <button className="btn ghost sm" disabled={!hidden.size} onClick={() => onChange({ ...layout, hidden: [] })}>
              Show all
            </button>
            <button className="btn ghost sm" disabled={!hidden.size && !moved} onClick={() => onChange(DEFAULT_LAYOUT)}>
              Reset
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

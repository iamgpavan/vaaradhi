import { useCallback, useEffect, useState } from "react";
import { Check, Copy, X } from "lucide-react";
import type { GridColumn } from "./DataGrid";

function pretty(v: string | null, type?: string) {
  if (v == null) return null;
  if (type && /json/i.test(type)) {
    try {
      return JSON.stringify(JSON.parse(v), null, 2);
    } catch {
      /* not valid JSON: show as-is */
    }
  }
  return v;
}

function CopyButton({ text, label }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className={label ? "btn sm" : "icon-btn sm"}
      title="Copy"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1200);
        } catch {
          /* clipboard unavailable */
        }
      }}
    >
      {done ? <Check size={12} /> : <Copy size={12} />}
      {label}
    </button>
  );
}

/** Text editor for one field; commits on blur when the text changed. */
function FieldEditor({ value, onCommit, label }: { value: string | null; onCommit: (v: string | null) => void; label: string }) {
  const [text, setText] = useState(value ?? "");
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    setText(value ?? "");
    setDirty(false);
  }, [value]);
  return (
    <div className="field-edit">
      <textarea
        aria-label={`Edit ${label}`}
        value={text}
        placeholder={value == null ? "NULL" : undefined}
        rows={Math.min(8, Math.max(1, text.split("\n").length))}
        spellCheck={false}
        onChange={(e) => (setText(e.target.value), setDirty(true))}
        onBlur={() => dirty && onCommit(text)}
        onKeyDown={(e) => {
          if (e.key === "Escape") (e.stopPropagation(), setText(value ?? ""), setDirty(false));
        }}
      />
    </div>
  );
}

const PREF_KEY = "vaaradhi.inspector";

/**
 * Whether the row panel is shown. It is opened on purpose (button or ⌘I) and
 * then stays put, so selecting rows never resizes the grid under the pointer.
 */
export function useInspectorPref(): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(PREF_KEY) === "1";
    } catch {
      return false;
    }
  });
  const set = useCallback((v: boolean) => {
    setOpen(v);
    try {
      localStorage.setItem(PREF_KEY, v ? "1" : "0");
    } catch {
      /* only a convenience */
    }
  }, []);
  return [open, set];
}

interface Props {
  columns: GridColumn[];
  /** Selected row; the panel stays open with a hint when none is selected. */
  row?: (string | null)[];
  onClose: () => void;
  /** Editable fields; edits are staged by the caller. */
  canEdit?: (col: number) => boolean;
  onEdit?: (col: number, value: string | null) => void;
}

/** Selected row as a vertical form. */
export function Inspector({ columns, row, onClose, canEdit, onEdit }: Props) {
  if (!row)
    return (
      <aside className="inspector">
        <header className="inspector-head">
          <span className="result-title">Row</span>
          <span className="spacer" />
          <button className="icon-btn sm" onClick={onClose} aria-label="Close inspector">
            <X size={13} />
          </button>
        </header>
        <div className="inspector-empty muted">Select a row to see its fields.</div>
      </aside>
    );
  const asJson = JSON.stringify(Object.fromEntries(columns.map((c, i) => [c.name, row[i]])), null, 2);
  return (
    <aside className="inspector">
      <header className="inspector-head">
        <span className="result-title">Row</span>
        <span className="spacer" />
        <CopyButton text={asJson} label="JSON" />
        <button className="icon-btn sm" onClick={onClose} aria-label="Close inspector">
          <X size={13} />
        </button>
      </header>
      <div className="inspector-body">
        {columns.map((c, i) => {
          const v = pretty(row[i], c.type);
          return (
            <div key={c.name + i} className="field-view">
              <div className="field-view-head">
                <span className="field-view-name">{c.name}</span>
                {c.type && <span className="field-view-type">{c.type}</span>}
                <span className="spacer" />
                {v != null && <CopyButton text={row[i]!} />}
              </div>
              {onEdit && canEdit?.(i) ? (
                <FieldEditor value={row[i]} label={c.name} onCommit={(nv) => onEdit(i, nv)} />
              ) : v == null ? (
                <div className="field-view-null">NULL</div>
              ) : (
                <pre className="field-view-value">{v}</pre>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
}

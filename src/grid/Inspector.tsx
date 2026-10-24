import { useState } from "react";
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

/** Selected row as a vertical form. */
export function Inspector({ columns, row, onClose }: { columns: GridColumn[]; row: (string | null)[]; onClose: () => void }) {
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
              {v == null ? <div className="field-view-null">NULL</div> : <pre className="field-view-value">{v}</pre>}
            </div>
          );
        })}
      </div>
    </aside>
  );
}

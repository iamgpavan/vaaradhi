import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { CopyButton } from "../CopyButton";
import { cellText } from "./mongoFilter";
import { Visible } from "../Visible";

/** Text to copy for a value: strings as-is, everything else as JSON. */
const copyText = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

/** A string that holds JSON (double-encoded payloads): its parsed object or array, else undefined. */
export function jsonText(v: unknown): Record<string, unknown> | unknown[] | undefined {
  if (typeof v !== "string" || v.length > 200_000) return undefined;
  const t = v.trimStart();
  if (t[0] !== "{" && t[0] !== "[") return undefined;
  try {
    const p: unknown = JSON.parse(v);
    return p !== null && typeof p === "object" ? (p as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const isLeafObject = (v: Record<string, unknown>) => "$oid" in v || "$date" in v || "$numberDecimal" in v || "$numberLong" in v;

export function Value({ v }: { v: unknown }) {
  if (v === null) return <span className="jt-null">null</span>;
  if (typeof v === "string") return <span className="jt-str">"<Visible text={v} />"</span>;
  if (typeof v === "number") return <span className="jt-num">{v}</span>;
  if (typeof v === "boolean") return <span className="jt-bool">{String(v)}</span>;
  const o = v as Record<string, unknown>;
  if ("$oid" in o) return <span className="jt-oid">ObjectId("{cellText(o)}")</span>;
  if ("$date" in o) return <span className="jt-date">{cellText(o)}</span>;
  return <span>{cellText(o)}</span>;
}

function Node({ name, v, depth }: { name: string; v: unknown; depth: number }) {
  // JSON stored as text opens like an object; it stays text (copy gives the original string).
  const inner = jsonText(v);
  const shown = inner ?? v;
  const container = shown !== null && typeof shown === "object" && !isLeafObject(shown as Record<string, unknown>);
  const [open, setOpen] = useState(depth < 1);
  if (!container)
    return (
      <div className="jt-row" style={{ paddingLeft: depth * 16 + 18 }} title={typeof v === "string" && v.length > 80 ? v.slice(0, 2000) : undefined}>
        <span className="jt-key">{name}</span>
        <span className="jt-colon">: </span>
        <Value v={v} />
        <CopyButton text={() => copyText(v)} title={`Copy ${name}`} className="jt-copy" size={11} />
      </div>
    );
  const entries = Array.isArray(shown) ? shown.map((x, i) => [String(i), x] as const) : Object.entries(shown as Record<string, unknown>);
  return (
    <>
      <div className="jt-row jt-branch" style={{ paddingLeft: depth * 16 }} onClick={() => setOpen((o) => !o)}>
        <ChevronRight size={12} className={`chev ${open ? "open" : ""}`} />
        <span className="jt-key">{name}</span>
        <span className="jt-meta"> {Array.isArray(shown) ? `[${entries.length}]` : `{${entries.length}}`}</span>
        {inner && (
          <span className="jt-tag" title="Stored as a string that contains JSON">
            JSON text
          </span>
        )}
        <CopyButton text={() => copyText(v)} title={`Copy ${name}`} className="jt-copy" size={11} />
      </div>
      {open && entries.map(([k, x]) => <Node key={k} name={k} v={x} depth={depth + 1} />)}
    </>
  );
}

export function JsonTree({ doc }: { doc: Record<string, unknown> }) {
  return (
    <div className="jt">
      {Object.entries(doc).map(([k, v]) => (
        <Node key={k} name={k} v={v} depth={0} />
      ))}
    </div>
  );
}

/** One document as a card: a header with its _id, field count and a Copy button; collapsible. */
export interface CardAction {
  label: string;
  icon: React.ReactNode;
  onClick: () => void;
}

export function DocCard({
  doc,
  index,
  mode = "tree",
  state,
  label,
  actions,
  open: openProp,
  onToggle,
}: {
  doc: Record<string, unknown>;
  index: number;
  mode?: "tree" | "json";
  /** Staged change on this document. */
  state?: "edited" | "deleted" | "inserted";
  /** Header label instead of "#n". */
  label?: string;
  actions?: CardAction[];
  /** Controlled open state (a virtualised list keeps it while the card is off screen). */
  open?: boolean;
  onToggle?: () => void;
}) {
  const [ownOpen, setOwnOpen] = useState(true);
  const open = openProp ?? ownOpen;
  const setOpen = (f: (o: boolean) => boolean) => (onToggle ? onToggle() : setOwnOpen(f));
  const fields = Object.keys(doc).length;
  return (
    <div className={`doc-card tree-card${open ? "" : " closed"}${state ? ` ${state}` : ""}`}>
      <div className="tree-card-head">
        <button className="tree-card-toggle" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={`Document ${index + 1}`}>
          <ChevronRight size={12} className={`chev ${open ? "open" : ""}`} />
          <span className="tree-card-n">{label ?? `#${index + 1}`}</span>
          {"_id" in doc && <Value v={doc._id} />}
          <span className="spacer" />
          <span className="jt-meta">
            {fields} field{fields === 1 ? "" : "s"}
          </span>
        </button>
        {actions?.map((a) => (
          <button key={a.label} className="btn ghost sm card-copy" onClick={a.onClick} title={a.label} aria-label={a.label}>
            {a.icon}
            {a.label}
          </button>
        ))}
        <CopyButton text={() => JSON.stringify(doc, null, 2)} label="Copy" title="Copy document as JSON" className="btn ghost sm card-copy" />
      </div>
      {open && (mode === "json" ? <pre className="json-body">{JSON.stringify(doc, null, 2)}</pre> : <JsonTree doc={doc} />)}
    </div>
  );
}

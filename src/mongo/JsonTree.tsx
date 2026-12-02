import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { CopyButton } from "../CopyButton";
import { cellText } from "./mongoFilter";

/** Text to copy for a value: strings as-is, everything else as JSON. */
const copyText = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

const isLeafObject = (v: Record<string, unknown>) => "$oid" in v || "$date" in v || "$numberDecimal" in v || "$numberLong" in v;

export function Value({ v }: { v: unknown }) {
  if (v === null) return <span className="jt-null">null</span>;
  if (typeof v === "string") return <span className="jt-str">"{v}"</span>;
  if (typeof v === "number") return <span className="jt-num">{v}</span>;
  if (typeof v === "boolean") return <span className="jt-bool">{String(v)}</span>;
  const o = v as Record<string, unknown>;
  if ("$oid" in o) return <span className="jt-oid">ObjectId("{cellText(o)}")</span>;
  if ("$date" in o) return <span className="jt-date">{cellText(o)}</span>;
  return <span>{cellText(o)}</span>;
}

function Node({ name, v, depth }: { name: string; v: unknown; depth: number }) {
  const container = v !== null && typeof v === "object" && !isLeafObject(v as Record<string, unknown>);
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
  const entries = Array.isArray(v) ? v.map((x, i) => [String(i), x] as const) : Object.entries(v as Record<string, unknown>);
  return (
    <>
      <div className="jt-row jt-branch" style={{ paddingLeft: depth * 16 }} onClick={() => setOpen((o) => !o)}>
        <ChevronRight size={12} className={`chev ${open ? "open" : ""}`} />
        <span className="jt-key">{name}</span>
        <span className="jt-meta"> {Array.isArray(v) ? `[${entries.length}]` : `{${entries.length}}`}</span>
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
export function DocCard({ doc, index, mode = "tree" }: { doc: Record<string, unknown>; index: number; mode?: "tree" | "json" }) {
  const [open, setOpen] = useState(true);
  const fields = Object.keys(doc).length;
  return (
    <div className={`doc-card tree-card${open ? "" : " closed"}`}>
      <div className="tree-card-head">
        <button className="tree-card-toggle" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={`Document ${index + 1}`}>
          <ChevronRight size={12} className={`chev ${open ? "open" : ""}`} />
          <span className="tree-card-n">#{index + 1}</span>
          {"_id" in doc && <Value v={doc._id} />}
          <span className="spacer" />
          <span className="jt-meta">
            {fields} field{fields === 1 ? "" : "s"}
          </span>
        </button>
        <CopyButton text={() => JSON.stringify(doc, null, 2)} label="Copy" title="Copy document as JSON" className="btn ghost sm card-copy" />
      </div>
      {open && (mode === "json" ? <pre className="json-body">{JSON.stringify(doc, null, 2)}</pre> : <JsonTree doc={doc} />)}
    </div>
  );
}

import { Channel } from "@tauri-apps/api/core";
import { FileUp, Loader2, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { api, asApiError } from "./api";
import { approxRecords, detectDelimiter, guessFormat, preview, type ImportFormat, type Preview } from "./importParse";
import type { SessionClient } from "./session";
import { useConfirm } from "./useConfirm";

/** Parse the whole file for the preview up to this size (JSON arrays need it). */
const WHOLE_PREVIEW = 20 << 20;
const MAX_FILE = 256 << 20;

export type ImportTarget =
  | { kind: "table"; schema: string; table: string; columns: { name: string; type?: string }[] }
  | { kind: "collection"; db: string; collection: string };

interface Props {
  client: SessionClient;
  target: ImportTarget;
  onClose: () => void;
  /** Called after rows went in (even partly), so the view can reload. */
  onImported: () => void;
}

interface Picked {
  name: string;
  bytes: Uint8Array;
  head: string;
  whole?: string;
}

const SKIP = "";

/** Pick a CSV/JSON file, preview it, map its columns, and import with progress. */
export function ImportDialog({ client, target, onClose, onImported }: Props) {
  const { confirm, dialog } = useConfirm();
  const [file, setFile] = useState<Picked>();
  const [format, setFormat] = useState<ImportFormat>("csv");
  const [delimiter, setDelimiter] = useState(",");
  const [header, setHeader] = useState(true);
  const [emptyIsNull, setEmptyIsNull] = useState(true);
  /** Target column → source column name ("" = skip). */
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [state, setState] = useState<{ kind: "idle" } | { kind: "running"; rows: number } | { kind: "done"; inserted: number; error?: string } | { kind: "error"; message: string }>({ kind: "idle" });
  const input = useRef<HTMLInputElement>(null);

  const label = target.kind === "table" ? `${target.schema}.${target.table}` : `${target.db}.${target.collection}`;
  const documents = target.kind === "collection";

  const pv = useMemo((): { p?: Preview; error?: string } => {
    if (!file) return {};
    try {
      return { p: preview(format, file.head, { delimiter, header, whole: file.whole }) };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [file, format, delimiter, header]);

  // Target fields: the table's columns, or (CSV into a collection) the file's columns.
  const targets = target.kind === "table" ? target.columns.map((c) => c.name) : format === "csv" ? (pv.p?.columns ?? []) : [];
  const sourceFor = (col: string) => (col in mapping ? mapping[col] : pv.p?.columns.find((s) => s.toLowerCase() === col.toLowerCase()) ?? SKIP);
  const mapped = targets.map((t) => ({ column: t, source: sourceFor(t) })).filter((m) => m.source !== SKIP);
  const needsMapping = !(documents && format === "json");

  const pick = async (f: File) => {
    if (f.size > MAX_FILE) return setState({ kind: "error", message: "Import files are limited to 256 MB" });
    const bytes = new Uint8Array(await f.arrayBuffer());
    const head = new TextDecoder().decode(bytes.subarray(0, 256 << 10));
    const whole = bytes.length <= WHOLE_PREVIEW ? new TextDecoder().decode(bytes) : undefined;
    const fmt = guessFormat(f.name, head);
    setFormat(fmt);
    if (fmt === "csv") setDelimiter(/\.tsv$/i.test(f.name) ? "\t" : detectDelimiter(head.replace(/^﻿/, "")));
    setMapping({});
    setState({ kind: "idle" });
    setFile({ name: f.name, bytes, head: head.replace(/^﻿/, ""), whole: whole?.replace(/^﻿/, "") });
  };

  const run = async () => {
    if (!file || !pv.p) return;
    const about = pv.p.total ?? approxRecords(file.bytes, format, format === "csv" && header);
    const ok = await confirm({
      title: "Import rows",
      message: documents
        ? `Insert about ${about.toLocaleString()} documents into ${label}? They go in batches; if one fails, the documents before it stay.`
        : `Insert about ${about.toLocaleString()} rows into ${label}? It's all or nothing: any bad row rolls the whole import back.`,
      detail: `${file.name}${needsMapping ? `\n${mapped.map((m) => `${m.source} → ${m.column}`).join("\n")}` : ""}`,
      action: "Import",
    });
    if (!ok) return;
    setState({ kind: "running", rows: 0 });
    const idx = (name: string) => pv.p!.columns.indexOf(name);
    const spec = {
      format,
      delimiter,
      header,
      emptyIsNull,
      mapping: needsMapping ? mapped.map((m) => ({ column: m.column, source: format === "csv" && !header ? idx(m.source) : m.source })) : [],
    };
    const op = target.kind === "table" ? { op: "importRows", schema: target.schema, table: target.table } : { op: "importRows", db: target.db, collection: target.collection };
    try {
      const staged = await api.importStage(file.bytes);
      const channel = new Channel<{ rows: number }>();
      channel.onmessage = (p) => setState({ kind: "running", rows: p.rows });
      const r = await api.importRows(client.info.sessionId, staged, op, spec, channel);
      setState({ kind: "done", inserted: r.inserted, error: r.error });
      onImported();
    } catch (e) {
      const err = asApiError(e);
      setState(err.code === "cancelled" ? { kind: "idle" } : { kind: "error", message: err.message });
    }
  };

  const running = state.kind === "running";
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && !running && onClose()}>
      <div className="sheet import-sheet" role="dialog" aria-label={`Import into ${label}`}>
        <header className="sheet-head">
          <div>
            <h2>Import into {label}</h2>
            <p className="muted">CSV or JSON (an array of objects, or one object per line). Up to 256 MB.</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} disabled={running} aria-label="Close">
            <X size={16} />
          </button>
        </header>
        <div className="sheet-body">
          <div className="import-file">
            <input ref={input} type="file" accept=".csv,.tsv,.txt,.json,.ndjson,.jsonl" hidden aria-label="Import file" onChange={(e) => e.target.files?.[0] && void pick(e.target.files[0])} />
            <button className="btn" onClick={() => input.current?.click()} disabled={running}>
              <FileUp size={14} /> {file ? "Choose another file…" : "Choose file…"}
            </button>
            {file && <span className="muted">{file.name}</span>}
          </div>
          {file && (
            <div className="import-options">
              <label>
                Format{" "}
                <select value={format} onChange={(e) => setFormat(e.target.value as ImportFormat)} disabled={running}>
                  <option value="csv">CSV</option>
                  <option value="json">JSON</option>
                </select>
              </label>
              {format === "csv" && (
                <>
                  <label>
                    Delimiter{" "}
                    <select value={delimiter} onChange={(e) => setDelimiter(e.target.value)} disabled={running}>
                      <option value=",">Comma</option>
                      <option value=";">Semicolon</option>
                      <option value={"\t"}>Tab</option>
                      <option value="|">Pipe</option>
                    </select>
                  </label>
                  <label>
                    <input type="checkbox" checked={header} onChange={(e) => (setHeader(e.target.checked), setMapping({}))} disabled={running} /> First row is a header
                  </label>
                  <label>
                    <input type="checkbox" checked={emptyIsNull} onChange={(e) => setEmptyIsNull(e.target.checked)} disabled={running} /> Empty fields are NULL
                  </label>
                </>
              )}
            </div>
          )}
          {pv.error && <div className="status error">{pv.error}</div>}
          {pv.p && needsMapping && (
            <table className="grid kv import-map">
              <thead>
                <tr>
                  <th>{documents ? "Field" : "Column"}</th>
                  <th>From file</th>
                  <th>First value</th>
                </tr>
              </thead>
              <tbody>
                {targets.map((t) => {
                  const src = sourceFor(t);
                  const sample = src === SKIP ? undefined : pv.p!.rows[0]?.[pv.p!.columns.indexOf(src)];
                  const type = target.kind === "table" ? target.columns.find((c) => c.name === t)?.type : undefined;
                  return (
                    <tr key={t}>
                      <td>
                        {t} {type && <span className="muted small">{type}</span>}
                      </td>
                      <td>
                        <select aria-label={`Source for ${t}`} value={src} onChange={(e) => setMapping({ ...mapping, [t]: e.target.value })} disabled={running}>
                          <option value={SKIP}>— skip —</option>
                          {pv.p!.columns.map((c) => (
                            <option key={c} value={c}>
                              {c}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className={sample === null ? "null" : undefined}>{sample === undefined ? "" : (sample ?? "NULL")}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {pv.p && !needsMapping && <div className="muted small">{pv.p.rows.length ? `Documents are inserted as they are (extended JSON). First keys: ${pv.p.columns.slice(0, 12).join(", ")}` : "No records found."}</div>}
          {state.kind === "running" && (
            <div className="status muted" role="status">
              <Loader2 size={12} className="spin" /> Importing… {state.rows.toLocaleString()} rows
            </div>
          )}
          {state.kind === "done" && (
            <div className={`status ${state.error ? "error" : "ok"}`} role="status">
              Imported {state.inserted.toLocaleString()} {documents ? "documents" : "rows"}
              {state.error && `, then stopped: ${state.error}`}
            </div>
          )}
          {state.kind === "error" && (
            <div className="status error" role="status">
              {state.message}
            </div>
          )}
        </div>
        <footer className="sheet-foot">
          <span className="spacer" />
          {running ? (
            <button className="btn" onClick={() => client.cancel()}>
              Cancel import
            </button>
          ) : (
            <>
              <button className="btn ghost" onClick={onClose}>
                {state.kind === "done" ? "Close" : "Cancel"}
              </button>
              <button className="btn primary" onClick={() => void run()} disabled={!pv.p || !!pv.error || (needsMapping && mapped.length === 0)}>
                Import
              </button>
            </>
          )}
        </footer>
      </div>
      {dialog}
    </div>
  );
}

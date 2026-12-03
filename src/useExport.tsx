import { Channel } from "@tauri-apps/api/core";
import { Download, Loader2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, asApiError, type Exported, type ExportFormat, type ExportOp, type ExportProgress } from "./api";
import type { SessionClient } from "./session";
import { ENGINES } from "./types";

export type ExportState =
  | { kind: "idle" }
  | { kind: "running"; progress: ExportProgress }
  | { kind: "done"; result: Exported }
  | { kind: "error"; message: string };

/** Formats an engine can stream whole results to: rows as CSV or JSON, documents as JSON. */
export function exportFormats(client: SessionClient): ExportFormat[] {
  const model = ENGINES[client.engine]?.model;
  return model === "sql" ? ["csv", "json"] : model === "document" ? ["json"] : [];
}

const size = (b: number) => (b < 1024 ? `${b} B` : b < 1 << 20 ? `${(b / 1024).toFixed(0)} KB` : `${(b / (1 << 20)).toFixed(1)} MB`);

/**
 * Stream a whole result (query, table or collection) to Downloads, with progress
 * and Cancel. Runs read-only in the backend; production asks for Touch ID first.
 */
export function useExport(client: SessionClient) {
  const [state, setState] = useState<ExportState>({ kind: "idle" });
  const live = useRef(true);
  // Set on every mount: StrictMode (dev) unmounts and remounts once, and the
  // cleanup alone would leave this false, hiding all progress and results.
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const set = (s: ExportState) => live.current && setState(s);

  const start = async (op: ExportOp, format: ExportFormat, name: string) => {
    if (state.kind === "running") return;
    set({ kind: "running", progress: { rows: 0, bytes: 0, truncated: false } });
    const run = () => {
      const channel = new Channel<ExportProgress>();
      channel.onmessage = (progress) => set({ kind: "running", progress });
      return api.exportRows(client.info.sessionId, op, format, name, channel);
    };
    try {
      let result: Exported;
      try {
        result = await run();
      } catch (e) {
        // A session closed while idle: nothing ran, so reopen and start again.
        if (asApiError(e).code !== "expired") throw e;
        await client.reconnect();
        result = await run();
      }
      set({ kind: "done", result });
    } catch (e) {
      const err = asApiError(e);
      set(err.code === "cancelled" ? { kind: "idle" } : { kind: "error", message: err.message });
    }
  };

  const cancel = () => client.cancel();
  const dismiss = () => set({ kind: "idle" });
  return { state, start, cancel, dismiss, busy: state.kind === "running" };
}

export type ExportControl = ReturnType<typeof useExport>;

/** One-line status for a running or finished export. */
export function ExportStatus({ x }: { x: ExportControl }) {
  const s = x.state;
  if (s.kind === "idle") return null;
  return (
    <div className={`export-status${s.kind === "error" ? " error" : ""}`} role="status">
      {s.kind === "running" ? (
        <>
          <Loader2 size={12} className="spin" />
          <span>
            Exporting… {s.progress.rows.toLocaleString()} rows · {size(s.progress.bytes)}
          </span>
          <button className="btn ghost sm" onClick={x.cancel}>
            Cancel
          </button>
        </>
      ) : (
        <>
          {s.kind === "done" && <Download size={12} />}
          <span>
            {s.kind === "done"
              ? `Saved ${s.result.rows.toLocaleString()} rows to ${s.result.path}${s.result.truncated ? " (stopped at the export limit)" : ""}`
              : s.message}
          </span>
          <button className="icon-btn sm" onClick={x.dismiss} aria-label="Dismiss">
            <X size={12} />
          </button>
        </>
      )}
    </div>
  );
}

/** "Export all" button with a format menu (or a single button when one format applies). */
export function ExportAllButton({
  x,
  formats,
  label,
  onExport,
}: {
  x: ExportControl;
  formats: ExportFormat[];
  label: string;
  onExport: (format: ExportFormat) => void;
}) {
  const [open, setOpen] = useState(false);
  if (!formats.length) return null;
  const pick = (f: ExportFormat) => {
    setOpen(false);
    onExport(f);
  };
  return (
    <span className="export-all">
      <button
        className="btn ghost sm"
        disabled={x.busy}
        onClick={() => (formats.length === 1 ? pick(formats[0]) : setOpen((o) => !o))}
        title={`${label} to Downloads (every row, read-only)`}
        aria-haspopup={formats.length > 1 ? "menu" : undefined}
        aria-expanded={formats.length > 1 ? open : undefined}
      >
        <Download size={12} /> {label}
        {formats.length === 1 ? ` (${formats[0].toUpperCase()})` : "…"}
      </button>
      {open && (
        <span className="export-menu" role="menu">
          {formats.map((f) => (
            <button key={f} role="menuitem" onClick={() => pick(f)}>
              {f.toUpperCase()}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}

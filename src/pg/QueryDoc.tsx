import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRightLeft, Bookmark, CheckCircle2, Clock, Database, FileSearch, Loader2, Play, PlayCircle, Trash2, XCircle } from "lucide-react";
import { api, asApiError, type HistoryEntry, type ResultSet, type SavedQuery } from "../api";
import { DataGrid } from "../grid/DataGrid";
import { Inspector } from "../grid/Inspector";
import type { SessionClient } from "../session";
import { ENGINES } from "../types";
import { queryWithConfirm, useConfirm } from "../useConfirm";
import { Kbd, ReadOnlyTag } from "../ui";
import { SqlEditor, type SchemaTable, type SqlEditorHandle } from "./SqlEditor";
import { splitStatements } from "./sql";

interface Props {
  client: SessionClient;
  active: boolean;
  sql: string;
  onSqlChange: (sql: string) => void;
  /** Database this tab runs on; shown so it can't be confused with the sidebar's. */
  database?: string;
  /** The sidebar's database when it differs from `database`. */
  sidebarDb?: string;
  /** Rebind this tab to `sidebarDb`. */
  onUseSidebarDb?: () => void;
}

interface Run {
  sql: string;
  ok: boolean;
  result?: ResultSet;
  error?: string;
  plan?: boolean;
}

type Panel = { kind: "result"; index: number } | { kind: "messages" } | { kind: "history" } | { kind: "saved" };

// One autocomplete fetch per session, shared by every query tab on it.
const schemaCache = new WeakMap<SessionClient, Promise<SchemaTable[]>>();
function schemaFor(client: SessionClient) {
  let p = schemaCache.get(client);
  if (!p) {
    p = client.call<SchemaTable[]>({ op: "completions" }).catch(() => []);
    schemaCache.set(client, p);
  }
  return p;
}

const ago = (ms: number) => {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(ms).toLocaleDateString();
};

export function QueryDoc({ client, active, sql, onSqlChange, database, sidebarDb, onUseSidebarDb }: Props) {
  const { confirm, dialog } = useConfirm();
  const editor = useRef<SqlEditorHandle>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [panel, setPanel] = useState<Panel>({ kind: "result", index: 0 });
  const [running, setRunning] = useState(false);
  const [selected, setSelected] = useState<number>();
  const [schema, setSchema] = useState<SchemaTable[]>([]);
  const [analyze, setAnalyze] = useState(false);
  const explainSyntax = ENGINES[client.engine].explain;
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [historySearch, setHistorySearch] = useState("");
  const [saved, setSaved] = useState<SavedQuery[]>([]);
  const [saving, setSaving] = useState<string | null>(null);
  const cancelled = useRef(false);

  useEffect(() => {
    schemaFor(client).then(setSchema);
  }, [client]);

  const loadHistory = useCallback(
    () => api.historyList(client.profileId, historySearch).then(setHistory).catch(() => {}),
    [client.profileId, historySearch],
  );
  const loadSaved = useCallback(() => api.savedList(client.profileId).then(setSaved).catch(() => {}), [client.profileId]);
  useEffect(() => {
    if (panel.kind === "history") loadHistory();
    if (panel.kind === "saved") loadSaved();
  }, [panel.kind, loadHistory, loadSaved]);

  const execute = async (statements: string[], plan = false) => {
    if (running || !statements.length) return;
    setRunning(true);
    cancelled.current = false;
    setSelected(undefined);
    const out: Run[] = [];
    setRuns([]);
    for (const stmt of statements) {
      if (cancelled.current) break;
      const ex = explainSyntax;
      const prefix = ex ? (analyze && client.readOnly && ex.analyze ? ex.analyze : ex.plain) : "";
      const text = plan ? `${prefix}${stmt}` : stmt;
      const started = performance.now();
      let run: Run;
      try {
        const result = await queryWithConfirm<ResultSet>(client, text, confirm);
        run = { sql: stmt, ok: true, result, plan };
      } catch (e) {
        run = { sql: stmt, ok: false, error: asApiError(e).message, plan };
      }
      out.push(run);
      setRuns([...out]);
      api
        .historyAdd({
          profileId: client.profileId,
          database: client.database ?? null,
          sql: text,
          elapsedMs: run.result?.elapsedMs ?? Math.round(performance.now() - started),
          ok: run.ok,
          rows: run.result ? (run.result.columns.length ? run.result.rowCount : run.result.affected) : null,
          error: run.error ?? null,
        })
        .catch(() => {});
      if (!run.ok) break; // stop at the first error, like psql -v ON_ERROR_STOP
    }
    const firstGrid = out.findIndex((r) => r.ok && r.result && r.result.columns.length);
    setPanel(out.some((r) => !r.ok) || firstGrid < 0 ? { kind: "messages" } : { kind: "result", index: firstGrid });
    setRunning(false);
  };

  const runCurrent = () => {
    const text = editor.current?.currentText() ?? "";
    if (text) execute([text]);
  };
  const runAll = () => execute(splitStatements(sql).map((s) => s.text));
  const explain = () => {
    const text = editor.current?.currentText() ?? "";
    if (text) execute([text], true);
  };
  const cancel = () => {
    cancelled.current = true;
    client.cancel();
  };

  const saveCurrent = async (name: string) => {
    try {
      await api.savedUpsert({ profileId: client.profileId, name, sql });
      setSaving(null);
      setPanel({ kind: "saved" });
      loadSaved();
    } catch {
      /* validation message shown by disabled state */
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (active && e.metaKey && e.key === "." && running) {
        e.preventDefault();
        cancel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const gridRuns = runs.map((r, i) => ({ r, i })).filter(({ r }) => r.ok && r.result && r.result.columns.length);
  const current = panel.kind === "result" ? runs[panel.index] : undefined;
  const currentCols = current?.result?.columns.map((name) => ({ name })) ?? [];

  return (
    <div className="doc">
      {dialog}
      <div className="editor-pane">
        <SqlEditor
          ref={editor}
          value={sql}
          onChange={onSqlChange}
          onRun={runCurrent}
          onRunAll={runAll}
          onExplain={explain}
          onSave={() => setSaving(sql.split("\n")[0].slice(0, 60) || "Untitled")}
          schema={schema}
          placeholder="Write SQL…  ⌘↵ run · ⌘⇧↵ run all · ⌘E explain · ⌃Space complete"
        />
        <div className="editor-bar">
          {saving != null ? (
            <form
              className="save-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (saving.trim() && sql.trim()) saveCurrent(saving.trim());
              }}
            >
              <Bookmark size={12} />
              <input autoFocus value={saving} onChange={(e) => setSaving(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setSaving(null)} placeholder="Name this query" maxLength={120} />
              <button className="btn primary sm" disabled={!saving.trim() || !sql.trim()}>
                Save
              </button>
              <button type="button" className="btn ghost sm" onClick={() => setSaving(null)}>
                Cancel
              </button>
            </form>
          ) : (
            <>
              {database && (
                <span className={`db-chip${sidebarDb ? " differs" : ""}`} title={`This tab runs on database “${database}”`}>
                  <Database size={11} /> {database}
                </span>
              )}
              {sidebarDb && onUseSidebarDb && (
                <button className="btn ghost sm" onClick={onUseSidebarDb} disabled={running} title={`Run this tab on “${sidebarDb}” instead`}>
                  <ArrowRightLeft size={12} /> Use {sidebarDb}
                </button>
              )}
              {client.readOnly && <ReadOnlyTag />}
              {explainSyntax?.analyze && (
                <label className="toggle small" title={client.readOnly ? "EXPLAIN ANALYZE executes the query" : "Only on read-only connections, because ANALYZE executes the query"}>
                  <input type="checkbox" checked={analyze && client.readOnly} disabled={!client.readOnly} onChange={(e) => setAnalyze(e.target.checked)} />
                  <span className="switch" />
                  Analyze
                </label>
              )}
              <span className="spacer" />
              <button className="btn ghost sm" onClick={() => setSaving(sql.split("\n")[0].slice(0, 60) || "Untitled")} title="Save query (⌘S)">
                <Bookmark size={12} /> Save
              </button>
              <button className="btn ghost sm" onClick={explain} disabled={running} title="Explain (⌘E)">
                <FileSearch size={12} /> Explain
              </button>
              <button className="btn sm" onClick={runAll} disabled={running} title="Run all (⌘⇧↵)">
                <PlayCircle size={12} /> Run all
              </button>
              {running ? (
                <button className="btn sm danger" onClick={cancel} title="Cancel (⌘.)">
                  <Loader2 size={13} className="spin" /> Cancel
                </button>
              ) : (
                <button className="btn primary sm" onClick={runCurrent} title="Run statement at cursor (⌘↵)">
                  <Play size={12} /> Run <Kbd>⌘↵</Kbd>
                </button>
              )}
            </>
          )}
        </div>
      </div>

      <div className="panel-tabs">
        {gridRuns.map(({ r, i }, n) => (
          <button key={i} className={panel.kind === "result" && panel.index === i ? "on" : ""} onClick={() => setPanel({ kind: "result", index: i })}>
            {r.plan ? "Plan" : `Result ${gridRuns.length > 1 ? n + 1 : ""}`}
          </button>
        ))}
        <button className={panel.kind === "messages" ? "on" : ""} onClick={() => setPanel({ kind: "messages" })}>
          Messages {runs.some((r) => !r.ok) && <span className="err-dot" />}
        </button>
        <button className={panel.kind === "history" ? "on" : ""} onClick={() => setPanel({ kind: "history" })}>
          History
        </button>
        <button className={panel.kind === "saved" ? "on" : ""} onClick={() => setPanel({ kind: "saved" })}>
          Saved
        </button>
        <span className="spacer" />
        {current?.result && (
          <span className="result-meta">
            {current.result.rowCount.toLocaleString()} rows{current.result.truncated && ` · first ${current.result.rows.length.toLocaleString()}`} · {current.result.elapsedMs} ms
          </span>
        )}
      </div>

      <div className="doc-body">
        <div className="doc-main">
          {panel.kind === "result" &&
            (!current ? (
              <div className="result-empty muted">{running ? "Running…" : "Run a query to see results"}</div>
            ) : current.plan && current.result && current.result.columns.length === 1 ? (
              <pre className="code-block plan">{current.result.rows.map((r) => r[0]).join("\n")}</pre>
            ) : current.result ? (
              <DataGrid columns={currentCols} rows={current.result.rows} selected={selected} onSelect={setSelected} />
            ) : null)}

          {panel.kind === "messages" && (
            <div className="messages">
              {runs.length === 0 && <div className="result-empty muted">No messages yet</div>}
              {runs.map((r, i) => (
                <div key={i} className={`message ${r.ok ? "ok" : "error"}`}>
                  {r.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                  <div className="message-body">
                    <code>{r.sql.length > 200 ? r.sql.slice(0, 200) + "…" : r.sql}</code>
                    <span>
                      {r.ok
                        ? r.result?.columns.length
                          ? `${r.result.rowCount.toLocaleString()} rows · ${r.result.elapsedMs} ms`
                          : `${r.result?.affected ?? 0} affected · ${r.result?.elapsedMs} ms`
                        : r.error}
                    </span>
                  </div>
                </div>
              ))}
              {running && (
                <div className="message">
                  <Loader2 size={13} className="spin" /> Running…
                </div>
              )}
            </div>
          )}

          {panel.kind === "history" && (
            <div className="history">
              <div className="history-bar">
                <input value={historySearch} onChange={(e) => setHistorySearch(e.target.value)} placeholder="Search history" spellCheck={false} />
                <button
                  className="btn ghost sm danger"
                  onClick={async () => {
                    if (!(await confirm({ title: "Clear history", message: "Clear query history for this connection?", action: "Clear" }))) return;
                    await api.historyClear(client.profileId).catch(() => {});
                    loadHistory();
                  }}
                >
                  <Trash2 size={12} /> Clear
                </button>
              </div>
              {history.length === 0 && <div className="result-empty muted">No history yet</div>}
              {history.map((h) => (
                <button key={h.id} className="history-item" onClick={() => onSqlChange(h.sql)} title="Load into editor">
                  {h.ok ? <CheckCircle2 size={12} className="ok" /> : <XCircle size={12} className="err" />}
                  <code>{h.sql}</code>
                  <span className="history-meta">
                    {h.database && <span>{h.database}</span>}
                    <span>{h.elapsedMs} ms</span>
                    <span>
                      <Clock size={10} /> {ago(h.at)}
                    </span>
                    {h.ephemeral && <span title="Production history is kept in memory only">not saved</span>}
                  </span>
                </button>
              ))}
            </div>
          )}

          {panel.kind === "saved" && (
            <div className="history">
              {saved.length === 0 && <div className="result-empty muted">No saved queries. Press ⌘S in the editor to save one.</div>}
              {saved.map((s) => (
                <div key={s.id} className="history-item saved" onClick={() => onSqlChange(s.sql)} role="button" tabIndex={0}>
                  <Bookmark size={12} />
                  <div className="saved-body">
                    <b>{s.name}</b>
                    <code>{s.sql}</code>
                  </div>
                  <button
                    className="icon-btn sm"
                    aria-label="Delete saved query"
                    onClick={async (e) => {
                      e.stopPropagation();
                      await api.savedDelete(s.id).catch(() => {});
                      loadSaved();
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
        {current?.result && !current.plan && selected != null && current.result.rows[selected] && (
          <Inspector columns={currentCols} row={current.result.rows[selected]} onClose={() => setSelected(undefined)} />
        )}
      </div>
    </div>
  );
}

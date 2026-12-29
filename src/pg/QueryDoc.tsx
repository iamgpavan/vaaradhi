import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlignLeft, Bookmark, Pin, CheckCircle2, ChevronDown, ChevronUp, Clock, FileSearch, Loader2, PanelRight, Play, PlayCircle, Trash2, XCircle } from "lucide-react";
import { api, asApiError, type HistoryEntry, type ResultSet, type SavedQuery } from "../api";
import { ContextMenu } from "../ContextMenu";
import { DataGrid, type ColumnWidths } from "../grid/DataGrid";
import { ColumnPicker } from "../grid/ColumnPicker";
import { arrange, DEFAULT_LAYOUT, isDefault, toggle, type ColumnLayout } from "../grid/columnLayout";
import { useDraft } from "../useDraft";
import { Inspector, useInspectorPref } from "../grid/Inspector";
import type { SessionClient } from "../session";
import { ENGINES } from "../types";
import { queryWithConfirm, useConfirm } from "../useConfirm";
import { Kbd, WriteLock } from "../ui";
import { Splitter } from "../Splitter";
import { PANES, usePaneWidth } from "../pane";
import type { TabColor } from "../tabColors";
import { DatabasePicker, type DbEntry } from "../workspace/DatabasePicker";
import { SqlEditor, type SchemaTable, type SqlEditorHandle } from "./SqlEditor";
import { invalidateSchema, schemaFor } from "./schemaCache";
import { SchemaPicker } from "./SchemaPicker";
import { SavedPanel } from "./SavedPanel";
import { ParamBar } from "./ParamBar";
import { PlanView } from "./PlanView";
import { ComparePanel } from "./ComparePanel";
import { placeholders, type QueryParam } from "./params";
import { splitStatements, tokenize } from "./sql";
import { ExportAllButton, ExportStatus, exportFormats, useExport } from "../useExport";
import { keys, mod } from "../platform";

/** Most rows a query result may keep ("Load up to 50,000"); the backend caps it too. */
const MAX_QUERY_ROWS = 50_000;

interface Props {
  client: SessionClient;
  active: boolean;
  sql: string;
  onSqlChange: (sql: string) => void;
  /** Where this tab runs, shown and switchable at the top of the editor. */
  target?: QueryTarget;
  /** A statement changed the schema (CREATE/ALTER/DROP…): the tree should reload. */
  onSchemaChanged?: () => void;
}

const DDL = new Set(["CREATE", "ALTER", "DROP", "RENAME", "COMMENT"]);

/** First keyword of a statement, skipping whitespace and comments. */
function firstWord(sql: string): string {
  const t = tokenize(sql).find((x) => x.kind !== "space" && x.kind !== "comment");
  return t ? t.text.toUpperCase() : "";
}

export interface QueryTarget {
  /** Database (or default schema) this tab runs on. */
  label: string;
  kind: "database" | "schema";
  /** The tab's color, so the picker matches the tab and the tree. */
  color?: TabColor;
  /** Session used to list the choices. */
  baseClient: SessionClient;
  /** Choices (default: the `databases` op). */
  list?: () => Promise<DbEntry[]>;
  onPick: (name: string) => void | Promise<void>;
  onOpenInNewTab: (name: string) => void;
}

interface Run {
  sql: string;
  /** Database it ran on. */
  db?: string;
  ok: boolean;
  result?: ResultSet;
  error?: string;
  plan?: boolean;
  /** Placeholder values it ran with. */
  params?: QueryParam[];
}

/** Explain instead of running: only the plan, or (read-only) run it for real timings. */
type Plan = false | "plan" | "analyze";

type Panel = { kind: "result"; index: number } | { kind: "messages" } | { kind: "history" } | { kind: "saved" } | { kind: "compare" };


/** Latest run of each distinct statement, newest first. */
function dedupe(h: HistoryEntry[] | undefined): HistoryEntry[] {
  const seen = new Set<string>();
  return (h ?? []).filter((e) => e.ok && !seen.has(e.sql.trim()) && seen.add(e.sql.trim()));
}

const ago = (ms: number) => {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(ms).toLocaleDateString();
};

export function QueryDoc({ client, active, sql, onSqlChange, target, onSchemaChanged }: Props) {
  const { confirm, dialog } = useConfirm();
  const editor = useRef<SqlEditorHandle>(null);
  const [hasSelection, setHasSelection] = useState(false);
  // Placeholder values, kept for the tab in memory only (like the query text).
  const [paramValues, setParamValues] = useState<Record<string, string | null>>({});
  /** A run waiting for placeholder values from the parameter bar. */
  /** A result kept for comparing with later runs (memory only). */
  const [pinned, setPinned] = useState<{ run: Run; at: Date } | null>(null);
  const [pending, setPending] = useState<{ statements: string[]; plan: Plan; names: string[] } | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [panel, setPanel] = useState<Panel>({ kind: "result", index: 0 });
  const [running, setRunning] = useState(false);
  const [selected, setSelected] = useState<number>();
  const [schema, setSchema] = useState<SchemaTable[]>([]);
  const [explainMenu, setExplainMenu] = useState<{ x: number; y: number } | null>(null);
  const closeExplainMenu = useCallback(() => setExplainMenu(null), []);
  const explainSyntax = ENGINES[client.engine].explain;
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [historySearch, setHistorySearch] = useState("");
  const [saved, setSaved] = useState<SavedQuery[]>([]);
  const [saving, setSaving] = useState<string | null>(null);
  const [savingFolder, setSavingFolder] = useState("");
  const cancelled = useRef(false);
  const editorHeight = usePaneWidth(PANES.queryEditor);
  // A fresh tab offers recent and saved queries instead of an empty results area.
  const [starters, setStarters] = useState<{ recent: HistoryEntry[]; saved: SavedQuery[] }>();
  useEffect(() => {
    let live = true;
    Promise.all([api.historyList(client.profileId, "").catch(() => []), api.savedList(client.profileId).catch(() => [])]).then(
      ([h, sv]) => live && setStarters({ recent: dedupe(h).slice(0, 6), saved: (sv ?? []).slice(0, 6) }),
    );
    return () => {
      live = false;
    };
  }, [client.profileId]);
  const [collapsed, setCollapsed] = useState(false);
  const [showRow, setShowRow] = useInspectorPref();
  const ranOn = target?.label ?? client.database ?? undefined;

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

  const execute = async (statements: string[], plan: Plan = false, maxRows?: number, values: Record<string, string | null> = paramValues) => {
    if (running || !statements.length) return;
    setRunning(true);
    setCollapsed(false);
    cancelled.current = false;
    setSelected(undefined);
    const out: Run[] = [];
    // Explain adds a Plan tab beside the results it explains (replacing an older
    // plan); a normal run starts fresh.
    const kept = plan ? runs.filter((r) => !r.plan) : [];
    setRuns(kept);
    for (const stmt of statements) {
      if (cancelled.current) break;
      const ex = explainSyntax;
      const prefix = ex ? (plan === "analyze" && client.readOnly && ex.analyze ? ex.analyze : ex.plain) : "";
      const text = plan ? `${prefix}${stmt}` : stmt;
      const started = performance.now();
      let run: Run;
      const names = placeholders(stmt, client.engine);
      const params = names.length ? names.map((name) => ({ name, value: name in values ? values[name] : "" })) : undefined;
      try {
        const result = await queryWithConfirm<ResultSet>(client, text, confirm, { maxRows, params });
        run = { sql: stmt, db: ranOn, ok: true, result, plan: !!plan, params };
      } catch (e) {
        run = { sql: stmt, db: ranOn, ok: false, error: asApiError(e).message, plan: !!plan, params };
      }
      out.push(run);
      setRuns([...kept, ...out]);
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
    if (out.some((r) => r.ok && !r.plan && DDL.has(firstWord(r.sql)))) {
      invalidateSchema(client);
      schemaFor(client).then(setSchema);
      onSchemaChanged?.();
    }
    const firstGrid = out.findIndex((r) => r.ok && r.result && r.result.columns.length);
    setPanel(out.some((r) => !r.ok) || firstGrid < 0 ? { kind: "messages" } : { kind: "result", index: kept.length + firstGrid });
    setRunning(false);
  };

  const exporter = useExport(client);
  const formats = exportFormats(client);
  const exportName = (sql: string) => `query-${firstWord(sql).toLowerCase() || "result"}-${new Date().toISOString().slice(0, 10)}`;

  /**
   * Run, asking for placeholder values first: the parameter bar opens for new
   * names, and running again with the bar open uses its values.
   */
  const start = (statements: string[], plan: Plan = false) => {
    if (!statements.length) return;
    const names = [...new Set(statements.flatMap((s) => placeholders(s, client.engine)))];
    if (!names.length) {
      setPending(null);
      return execute(statements, plan);
    }
    if (pending && pending.names.join("\u0000") === names.join("\u0000")) {
      setPending({ statements, plan, names });
      return execute(statements, plan);
    }
    setPending({ statements, plan, names });
  };
  const runCurrent = () => {
    const text = editor.current?.currentText() ?? "";
    if (text) start([text]);
  };
  const runAll = () => start(splitStatements(sql).map((s) => s.text));
  const explain = (analyze = false) => {
    const text = editor.current?.currentText() ?? "";
    if (text) start([text], analyze ? "analyze" : "plan");
  };
  const fromParams = (ps?: QueryParam[]) => Object.fromEntries((ps ?? []).map((p) => [p.name, p.value]));
  const cancel = () => {
    cancelled.current = true;
    client.cancel();
  };

  const saveCurrent = async (name: string) => {
    try {
      await api.savedUpsert({ profileId: client.profileId, name, sql, folder: savingFolder.trim() || null });
      setSaving(null);
      setPanel({ kind: "saved" });
      loadSaved();
    } catch {
      /* validation message shown by disabled state */
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (active && mod(e) && e.key === "." && running) {
        e.preventDefault();
        cancel();
      } else if (active && mod(e) && e.key === "i") {
        e.preventDefault();
        setShowRow(!showRow);
      } else if (active && mod(e) && e.key === "j") {
        e.preventDefault();
        setCollapsed((c) => !c);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const gridRuns = runs.map((r, i) => ({ r, i })).filter(({ r }) => r.ok && r.result && r.result.columns.length);
  const current = panel.kind === "result" ? runs[panel.index] : undefined;
  const latest = [...gridRuns].reverse().find(({ r }) => !r.plan)?.r;
  const planRows = current?.plan ? current.result?.rows : undefined;
  const planLines = useMemo(() => (planRows ?? []).map((r) => r[0] ?? ""), [planRows]);
  const currentCols = useMemo(
    () => current?.result?.columns.map((name) => ({ name })) ?? [],
    [current?.result],
  );
  // Unique keys for layout operations when query results contain repeated column names (matching DataGrid).
  const layoutKeys = useMemo(() => {
    const seen = new Map<string, number>();
    return currentCols.map((c) => {
      const n = seen.get(c.name) ?? 0;
      seen.set(c.name, n + 1);
      return n ? `${c.name}#${n}` : c.name;
    });
  }, [currentCols]);
  // Column widths per result shape, so re-running a query keeps the widths set by hand.
  const [resultWidths, setResultWidths] = useDraft<Record<string, ColumnWidths>>(client, "query:widths", {});
  // Column layout (hidden and order) per result shape too, memory only like the widths.
  const [resultLayouts, setResultLayouts] = useDraft<Record<string, ColumnLayout>>(client, "query:cols", {});
  const colSig = currentCols.map((c) => c.name).join("\u0000");
  const layout = resultLayouts[colSig] ?? DEFAULT_LAYOUT;
  const shown = useMemo(() => arrange(layoutKeys, layout), [layoutKeys, layout]);
  const identity = isDefault(layoutKeys, shown);
  const gridColumns = useMemo(() => (identity ? currentCols : shown.map((i) => currentCols[i])), [currentCols, shown, identity]);
  const fullRows = current?.result?.rows;
  const gridRows = useMemo(() => (!fullRows || identity ? fullRows : fullRows.map((r) => shown.map((i) => r[i]))), [fullRows, shown, identity]);
  const real = (c: number) => shown[c];

  const swatchStyle = target?.color ? ({ "--tc": `var(--tc-${target.color})` } as React.CSSProperties) : undefined;
  const startSave = () => setSaving(sql.split("\n")[0].slice(0, 60) || "Untitled");

  return (
    <div className="doc">
      {dialog}
      <div className="query-bar">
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
            <input
              className="save-folder"
              value={savingFolder}
              onChange={(e) => setSavingFolder(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && setSaving(null)}
              placeholder="Folder (optional)"
              aria-label="Folder"
              list="save-folders"
              maxLength={60}
            />
            <datalist id="save-folders">
              {[...new Set(saved.map((s) => s.folder).filter(Boolean))].map((f) => (
                <option key={f!} value={f!} />
              ))}
            </datalist>
            <button className="btn primary sm" disabled={!saving.trim() || !sql.trim()}>
              Save
            </button>
            <button type="button" className="btn ghost sm" onClick={() => setSaving(null)}>
              Cancel
            </button>
          </form>
        ) : (
          <>
            {target && (
              <div className="run-on" data-color={target.color} style={swatchStyle}>
                <span className="run-on-label">Run on</span>
                <DatabasePicker
                  client={target.baseClient}
                  current={target.label}
                  active={active}
                  list={target.list}
                  label={target.label}
                  buttonClass="db-btn run-on-btn"
                  buttonTitle={keys(`This tab runs on ${target.kind} “${target.label}” — click or ⌘K to change`)}
                  placeholder={`Run this tab on ${target.kind}…`}
                  verb="use"
                  onPick={target.onPick}
                  onSwitched={() => {}}
                  onOpenInNewTab={target.onOpenInNewTab}
                />
              </div>
            )}
            {ENGINES[client.engine].searchPath && <SchemaPicker client={client} database={target?.label} />}
            <WriteLock client={client} />
            <span className="spacer" />
            <button className="icon-btn sm" onClick={startSave} aria-label="Save query" title={keys("Save query (⌘S)")}>
              <Bookmark size={13} />
            </button>
            <button className="icon-btn sm" onClick={() => editor.current?.format()} aria-label="Format" title={keys("Format the selection or the statement at the cursor (⌘⇧F)")}>
              <AlignLeft size={13} />
            </button>
            <span className="split-btn">
              <button className="btn ghost sm" onClick={() => explain()} disabled={running} title={keys("Show the plan without running the query (⌘E)")}>
                <FileSearch size={12} /> Explain
              </button>
              {explainSyntax?.analyze && (
                <button
                  className="btn ghost sm"
                  disabled={running}
                  aria-label="More ways to explain"
                  aria-haspopup="menu"
                  aria-expanded={!!explainMenu}
                  onClick={(e) => {
                    const r = e.currentTarget.parentElement!.getBoundingClientRect();
                    setExplainMenu({ x: r.left, y: r.bottom + 4 });
                  }}
                >
                  <ChevronDown size={12} />
                </button>
              )}
            </span>
            {explainMenu && (
              <ContextMenu
                x={explainMenu.x}
                y={explainMenu.y}
                items={[
                  { label: "Plan only", onSelect: () => explain() },
                  client.readOnly
                    ? { label: "Run it and show real timings", onSelect: () => explain(true) }
                    : { label: "Timings need read-only", disabled: true, onSelect: () => {} },
                ]}
                onClose={closeExplainMenu}
              />
            )}
            <button className="btn sm" onClick={runAll} disabled={running} title={keys("Run all (⌘⇧↵)")}>
              <PlayCircle size={12} /> Run all
            </button>
            {running ? (
              <button className="btn sm danger" onClick={cancel} title={keys("Cancel (⌘.)")}>
                <Loader2 size={13} className="spin" /> Cancel
              </button>
            ) : (
              <button className="btn primary sm" onClick={runCurrent} title={`Run ${hasSelection ? "the selected text" : "statement at cursor"}${ranOn ? ` on ${ranOn}` : ""} ${keys("(⌘↵)")}`}>
                <Play size={12} /> {hasSelection ? "Run selection" : "Run"} <Kbd>⌘↵</Kbd>
              </button>
            )}
          </>
        )}
      </div>
      <div className="editor-pane" style={{ flex: collapsed ? "1 1 auto" : `0 1 ${editorHeight.width}px` }}>
        <SqlEditor
          ref={editor}
          value={sql}
          onChange={onSqlChange}
          onRun={runCurrent}
          onRunAll={runAll}
          onSelectionChange={setHasSelection}
          onExplain={() => explain()}
          onSave={startSave}
          schema={schema}
          placeholder={keys("Write SQL…  ⌘↵ run · ⌘⇧↵ run all · ⌘E explain · ⌃Space complete")}
        />
      </div>
      {pending && (
        <ParamBar
          names={pending.names}
          engine={client.engine}
          values={paramValues}
          running={running}
          onChange={setParamValues}
          onRun={() => execute(pending.statements, pending.plan)}
          onClose={() => setPending(null)}
        />
      )}
      {!collapsed && <Splitter state={editorHeight} label="Resize editor" axis="y" />}

      <div className="panel-tabs">
        {gridRuns.map(({ r, i }, n) => (
          <button key={i} className={panel.kind === "result" && panel.index === i ? "on" : ""} onClick={() => (setPanel({ kind: "result", index: i }), setCollapsed(false))}>
            {r.plan ? "Plan" : `Result${gridRuns.length > 1 ? ` ${n + 1}` : ""}`}
            {!r.plan && r.result && <span className="panel-count">{r.result.rowCount.toLocaleString()}</span>}
          </button>
        ))}
        <button className={panel.kind === "messages" ? "on" : ""} onClick={() => (setPanel({ kind: "messages" }), setCollapsed(false))}>
          Messages {runs.some((r) => !r.ok) && <span className="err-dot" />}
        </button>
        <button className={panel.kind === "history" ? "on" : ""} onClick={() => (setPanel({ kind: "history" }), setCollapsed(false))}>
          History
        </button>
        <button className={panel.kind === "saved" ? "on" : ""} onClick={() => (setPanel({ kind: "saved" }), setCollapsed(false))}>
          Saved
        </button>
        {pinned && (
          <button className={panel.kind === "compare" ? "on" : ""} onClick={() => (setPanel({ kind: "compare" }), setCollapsed(false))}>
            <Pin size={11} /> Compare
          </button>
        )}
        <span className="spacer" />
        {current?.result && !collapsed && (
          <span className="result-meta">
            {current.result.rowCount.toLocaleString()} rows{current.result.truncated && ` · first ${current.result.rows.length.toLocaleString()}`} · {current.result.elapsedMs} ms{current.db && ` · ${current.db}`}
          </span>
        )}
        {current?.result && !collapsed && !current.plan && current.result.truncated && current.result.rows.length < MAX_QUERY_ROWS && (
          <button className="more-btn" disabled={running} onClick={() => execute([current.sql], false, MAX_QUERY_ROWS, fromParams(current.params))} title="Run this statement again, keeping up to 50,000 rows">
            Load up to 50,000
          </button>
        )}
        {current?.result && !collapsed && !current.plan && current.result.columns.length > 0 && (
          <button
            className={`btn ghost sm${pinned?.run === current ? " on" : ""}`}
            onClick={() => setPinned(pinned?.run === current ? null : { run: current, at: new Date() })}
            aria-pressed={pinned?.run === current}
            title="Keep this result to compare with later runs"
          >
            <Pin size={12} /> {pinned?.run === current ? "Pinned" : "Pin"}
          </button>
        )}
        {current?.result && !collapsed && !current.plan && current.result.columns.length > 0 && (
          <ColumnPicker names={layoutKeys} layout={layout} onChange={(next) => setResultLayouts((all) => ({ ...all, [colSig]: next }))} />
        )}
        {current?.result && !collapsed && !current.plan && current.result.columns.length > 0 && (
          <ExportAllButton
            x={exporter}
            formats={formats}
            label="Export all"
            onExport={(f) => exporter.start({ op: "exportQuery", text: current.sql, params: current.params }, f, exportName(current.sql))}
          />
        )}
        <button className={`icon-btn sm${showRow ? " on" : ""}`} onClick={() => setShowRow(!showRow)} aria-pressed={showRow} aria-label="Row details" title={keys("Row details (⌘I)")}>
          <PanelRight size={13} />
        </button>
        <button className="icon-btn sm" onClick={() => setCollapsed((c) => !c)} aria-label={collapsed ? "Show results" : "Hide results"} title={keys(`${collapsed ? "Show" : "Hide"} results (⌘J)`)}>
          {collapsed ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
        </button>
      </div>

      <ExportStatus x={exporter} />
      <div className="doc-body" hidden={collapsed}>
        <div className="doc-main">
          {panel.kind === "result" &&
            (!current ? (
              running || runs.length || sql.trim() || !starters || (!starters.recent.length && !starters.saved.length) ? (
                <div className="result-empty muted">{running ? "Running…" : <>Run a query to see results · <Kbd>⌘↵</Kbd> run · <Kbd>⌘P</Kbd> open table</>}</div>
              ) : (
                <div className="starters">
                  {starters.recent.length > 0 && (
                    <section>
                      <h4>
                        <Clock size={12} /> Recent
                      </h4>
                      {starters.recent.map((h) => (
                        <button key={h.id} className="starter" onClick={() => onSqlChange(h.sql)} title="Load into editor">
                          <code>{h.sql}</code>
                          <span className="starter-meta">
                            {h.database && `${h.database} · `}
                            {ago(h.at)}
                          </span>
                        </button>
                      ))}
                    </section>
                  )}
                  {starters.saved.length > 0 && (
                    <section>
                      <h4>
                        <Bookmark size={12} /> Saved
                      </h4>
                      {starters.saved.map((q) => (
                        <button key={q.id} className="starter" onClick={() => onSqlChange(q.sql)} title="Load into editor">
                          <b>{q.name}</b>
                          <code>{q.sql}</code>
                        </button>
                      ))}
                    </section>
                  )}
                </div>
              )
            ) : current.plan && current.result && current.result.columns.length === 1 ? (
              <PlanView lines={planLines} truncated={current.result.truncated} />
            ) : current.result ? (
              <DataGrid
                columns={gridColumns}
                rows={gridRows ?? []}
                insertTarget={{ engine: client.engine, table: ["query_result"] }}
                selected={selected}
                onSelect={setSelected}
                exportName={`${ranOn ?? "query"}-results`}
                onRowNumberClick={() => setShowRow(true)}
                widths={resultWidths[colSig] ?? {}}
                onWidths={(w) => setResultWidths((all) => ({ ...all, [colSig]: w }))}
                headerItems={(c) => [
                  {
                    label: "Hide column",
                    disabled: shown.length === 1,
                    onSelect: () => setResultLayouts((all) => ({ ...all, [colSig]: toggle(all[colSig] ?? DEFAULT_LAYOUT, layoutKeys[real(c)], false) })),
                  },
                ]}
              />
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
                      {r.db && <span className="message-db">{r.db} · </span>}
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

          {panel.kind === "compare" &&
            pinned &&
            (latest?.result && latest !== pinned.run ? (
              <ComparePanel
                pinned={{ ...pinned.run.result!, label: `${pinned.run.sql.slice(0, 80)} · ${pinned.at.toLocaleTimeString()}` }}
                current={{ ...latest.result, label: latest.sql.slice(0, 80) }}
                onUnpin={() => (setPinned(null), setPanel({ kind: "result", index: 0 }))}
              />
            ) : (
              <div className="result-empty muted">Pinned {pinned.run.result!.rowCount.toLocaleString()} rows. Run a query to compare it with the pinned result.</div>
            ))}
          {panel.kind === "saved" && (
            <SavedPanel saved={saved} engine={client.engine} onOpen={onSqlChange} onInsert={(text) => editor.current?.insert(text)} onChanged={loadSaved} />
          )}
        </div>
        {showRow && panel.kind === "result" && current?.result && !current.plan && (
          <Inspector
            columns={currentCols}
            row={selected != null ? current.result.rows[selected] : undefined}
            onClose={() => setShowRow(false)}
            engine={client.engine}
            onPrev={selected != null && selected > 0 ? () => setSelected(selected - 1) : undefined}
            onNext={selected != null && selected < current.result.rows.length - 1 ? () => setSelected(selected + 1) : undefined}
          />
        )}
      </div>
    </div>
  );
}

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, FilePlus2, FileUp, Gauge, Loader2, Network, Play, Search, SlidersHorizontal, X } from "lucide-react";
import { asApiError, type TreeNode } from "../api";
import { type ColumnWidths, type SortKey } from "../grid/DataGrid";
import { CopyButton } from "../CopyButton";
import { toMongoFilter, type FieldTypes } from "../mongo/mongoFilter";
import { parseQuery } from "../mongo/relaxed";
import { DocEditor } from "../mongo/DocEditor";
import {
  addInsert, applied, changeCount, dropInsert, EMPTY_MONGO, previewEdits, scalarKind, setInsert, stageDocument, stageField, toggleDelete, toMongoEdits, typedFromText,
  type MongoStaged,
} from "../mongo/edits";
import { useConfirm } from "../useConfirm";
import { ImportDialog } from "../ImportDialog";
import { FilterBar } from "../pg/FilterBar";
import { OverviewDoc } from "../pg/OverviewDoc";
import { Splitter } from "../Splitter";
import { PANES, usePaneWidth } from "../pane";
import type { SessionClient } from "../session";
import { useDraft } from "../useDraft";
import { useTabbarSlot } from "../tabbarSlot";
import { Tree } from "../Tree";
import { GridSkeleton, Kbd, WriteLock } from "../ui";
import { ExportAllButton, ExportStatus, useExport } from "../useExport";
import type { Doc, FindResult, Schema, Target } from "./mongoTypes";
import { DocsView, LayoutSwitch, type DocsEditing, type DocsLayout } from "./MongoDocsView";
import { Aggregate, Indexes, SchemaView } from "./MongoTools";
import { mod } from "../platform";

// Loaded on first use, as in SQL connections.
const DiagramDoc = lazy(() => import("../pg/diagram/DiagramDoc"));



/** What the main pane shows: one collection, or a server-wide view. */
type View = { kind: "collection"; target: Target } | { kind: "overview" } | { kind: "diagram" };

export function MongoWorkspace({ client, active = true }: { client: SessionClient; header?: React.ReactNode; active?: boolean }) {
  const [view, setViewNow] = useState<View>();
  // Staged document edits in the open collection: switching away would drop them.
  const [dirty, setDirty] = useState(false);
  const { confirm, dialog } = useConfirm();
  const leave = useCallback(
    async (fn: () => void) => {
      if (dirty && !(await confirm({ title: "Discard changes", message: "Discard unsaved document changes?", action: "Discard" }))) return;
      setDirty(false);
      fn();
    },
    [dirty, confirm],
  );
  const setView = (v: View) => void leave(() => setViewNow(v));
  const [treeFilter, setTreeFilter] = useState("");
  const pane = usePaneWidth(PANES.sidebar);
  const target = view?.kind === "collection" ? view.target : undefined;
  const setTarget = (t: Target) => setView({ kind: "collection", target: t });

  const load = useCallback((path: string[]) => client.call<TreeNode[]>({ op: "browse", path }), [client]);

  return (
    <div className="ws" style={pane.columns}>
      <Splitter state={pane} label="Resize sidebar" />
      <aside className="ws-side">
        <div className="ws-side-actions">
          <button className={`btn sm ghost ${view?.kind === "overview" ? "on" : ""}`} onClick={() => setView({ kind: "overview" })}>
            <Gauge size={12} /> Overview
          </button>
          <button className={`btn sm ghost ${view?.kind === "diagram" ? "on" : ""}`} onClick={() => setView({ kind: "diagram" })}>
            <Network size={12} /> Diagram
          </button>
        </div>
        <div className="ws-filter">
          <Search size={12} />
          <input value={treeFilter} onChange={(e) => setTreeFilter(e.target.value)} aria-label="Filter collections" placeholder="Filter collections" spellCheck={false} />
        </div>
        <Tree
          load={load}
          onOpen={(path) => path.length === 2 && setTarget({ db: path[0], collection: path[1] })}
          selected={target ? `${target.db}\u0000${target.collection}` : undefined}
          filter={treeFilter}
        />
      </aside>
      <section className="ws-main">
        {view?.kind === "overview" ? (
          <OverviewDoc client={client} />
        ) : view?.kind === "diagram" ? (
          <Suspense fallback={<div className="result-empty muted">Loading diagram…</div>}>
            <DiagramDoc client={client} onOpenTable={(db, collection) => setTarget({ db, collection })} />
          </Suspense>
        ) : target ? (
          <CollectionView key={`${target.db}.${target.collection}`} client={client} target={target} active={active} onDirtyChange={setDirty} leave={leave} />
        ) : (
          <div className="result-empty muted">Pick a collection</div>
        )}
      </section>
      {dialog}
    </div>
  );
}

function CollectionView({
  client,
  target,
  active,
  onDirtyChange,
  leave,
}: {
  client: SessionClient;
  target: Target;
  active: boolean;
  onDirtyChange: (dirty: boolean) => void;
  /** Run `fn` after confirming that staged edits may be dropped. */
  leave: (fn: () => void) => Promise<void>;
}) {
  const [mode, setModeNow] = useState<"documents" | "aggregate" | "schema" | "indexes">("documents");
  // Leaving Documents unmounts it, and its staged edits with it.
  const setMode = (m: typeof mode) => (m === mode ? undefined : void leave(() => setModeNow(m)));
  const [schema, setSchema] = useState<Schema>();
  const [schemaError, setSchemaError] = useState<string>();

  useEffect(() => {
    let live = true;
    setSchemaError(undefined);
    client
      .call<Schema>({ op: "sampleSchema", ...target })
      .then((s) => live && setSchema(s))
      .catch((e) => {
        if (!live) return;
        setSchemaError(asApiError(e).message);
        setSchema({ sampled: 0, fields: [] });
      });
    return () => {
      live = false;
    };
  }, [client, target]);

  // How documents are shown (find results and pipeline output), remembered for the session.
  const [layout, setLayout] = useDraft<DocsLayout>(client, "mongo:layout", "table");
  /** Documents on screen (find page or pipeline output), for Copy all. */
  const [shown, setShown] = useState<Doc[]>([]);

  const types: FieldTypes = useMemo(() => Object.fromEntries((schema?.fields ?? []).map((f) => [f.path, f.types])), [schema]);

  const slot = useTabbarSlot();
  const header = (
    <>
      <span className="doc-title mono">
        {target.db}.<b>{target.collection}</b>
      </span>
      <WriteLock client={client} />
      <div className="seg small" role="tablist" aria-label="Collection view">
        {(["documents", "aggregate", "schema", "indexes"] as const).map((m) => (
          <button key={m} role="tab" aria-selected={mode === m} className={mode === m ? "on" : ""} onClick={() => setMode(m)}>
            {m[0].toUpperCase() + m.slice(1)}
          </button>
        ))}
      </div>
    </>
  );
  // Layout and Copy all sit at the end of the find / pipeline result bar.
  const tools = (
    <>
      {layout !== "table" && shown.length > 0 && (
        <CopyButton text={() => JSON.stringify(shown, null, 2)} label="Copy all" title="Copy the documents shown as a JSON array" />
      )}
      <LayoutSwitch value={layout} onChange={setLayout} />
    </>
  );

  return (
    <div className="doc">
      {/* One tab row: title and view switch sit in the connection's tab bar when there is one. */}
      {slot ? createPortal(header, slot) : <div className="doc-toolbar">{header}</div>}
      {mode === "documents" && (
        // Keyed per collection so its drafts (filter, sort, limit) are read for that collection, not carried over.
        <Documents key={`${target.db}.${target.collection}`} client={client} target={target} schema={schema} types={types} layout={layout} onDocs={setShown} tools={tools} active={active} onDirtyChange={onDirtyChange} />
      )}
      {mode === "aggregate" && <Aggregate client={client} target={target} layout={layout} onDocs={setShown} tools={tools} />}
      {mode === "schema" && <SchemaView schema={schema} error={schemaError} />}
      {mode === "indexes" && <Indexes client={client} target={target} />}
    </div>
  );
}

const LIMITS = [20, 50, 100, 200, 500, 1000];

/** `{ field: 1 }` / `{ field: -1 }` for a column header click; quoted when the name needs it. */
function sortText(keys: SortKey[]): string {
  if (!keys.length) return "";
  const name = (k: string) => (/^[A-Za-z_$][\w$.]*$/.test(k) ? k : JSON.stringify(k));
  return `{ ${keys.map((k) => `${name(k.column)}: ${k.desc ? -1 : 1}`).join(", ")} }`;
}

/** Header sort keys from the sort text, when it is a plain field → ±1 object. */
function sortKeys(text: string): SortKey[] {
  const p = parseQuery(text);
  if (!p.ok) return [];
  return Object.entries(p.value)
    .filter(([, v]) => v === 1 || v === -1)
    .map(([column, v]) => ({ column, desc: v === -1 }));
}

export function Documents({
  client,
  target,
  schema,
  types,
  layout = "table",
  onDocs,
  tools,
  active = true,
  onDirtyChange,
}: {
  client: SessionClient;
  target: Target;
  schema?: Schema;
  types: FieldTypes;
  layout?: DocsLayout;
  onDocs?: (docs: Doc[]) => void;
  /** Layout switch etc., shown at the end of the query bar. */
  tools?: ReactNode;
  /** Whether this connection's tab is in front (hidden tabs stay mounted). */
  active?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const at = `${target.db}.${target.collection}`;
  const [filter, setFilter] = useDraft(client, `mongo:filter:${at}`, "");
  const [sort, setSort] = useDraft(client, `mongo:sort:${at}`, "");
  const [limit, setLimit] = useDraft(client, `mongo:limit:${at}`, 50);
  const widths = useDraft<ColumnWidths>(client, `grid:${at}`, {});
  const [builder, setBuilder] = useState(false);
  const [skip, setSkip] = useState(0);
  const [result, setResult] = useState<FindResult>();
  const [error, setError] = useState<string>();
  const [running, setRunning] = useState(false);
  const pf = parseQuery(filter === "{}" ? "" : filter);
  useEffect(() => onDocs?.(result?.documents ?? []), [result, onDocs]);

  // ----- Editing (writable sessions only; staged until Save) -----
  const { confirm, dialog } = useConfirm();
  const [staged, setStaged] = useState<MongoStaged>(EMPTY_MONGO);
  const [editor, setEditor] = useState<{ title: string; doc?: Doc; lockedId?: unknown; apply: (d: Doc) => void }>();
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ text: string; error?: boolean }>();
  const loaded = result?.documents ?? [];
  const writable = !client.readOnly;
  const [importing, setImporting] = useState(false);
  const count = changeCount(staged);
  const nIns = staged.inserts.length;
  const viewDocs = useMemo(() => [...staged.inserts, ...loaded.map((d, i) => applied(d, staged.updates[i]))], [staged, loaded]);
  const pos = (r: number) => (r < nIns ? { ins: r } : { row: r - nIns });

  const editing: DocsEditing | undefined = writable
    ? {
        stateOf: (r) => {
          const p = pos(r);
          if (p.ins != null) return "inserted";
          if (staged.deletes.includes(p.row!)) return "deleted";
          return staged.updates[p.row!] ? "edited" : undefined;
        },
        isEdited: (r, f) => {
          const p = pos(r);
          const u = p.row != null ? staged.updates[p.row] : undefined;
          return !!u && (f in u.set || u.unset.includes(f));
        },
        canEditField: (r, f) => {
          const p = pos(r);
          if (f === "_id" || (p.row != null && staged.deletes.includes(p.row))) return false;
          return scalarKind(viewDocs[r][f]) !== undefined;
        },
        editText: (r, f, text) => {
          const p = pos(r);
          const base = p.ins != null ? staged.inserts[p.ins][f] : f in loaded[p.row!] ? loaded[p.row!][f] : undefined;
          const typed = typedFromText(text, base);
          if (!typed.ok) return setSaveMsg({ text: `${f}: ${typed.error}`, error: true });
          setSaveMsg(undefined);
          setStaged((st) => (p.ins != null ? setInsert(st, p.ins, { ...st.inserts[p.ins], [f]: typed.value }) : stageField(st, p.row!, f, typed.value, loaded[p.row!])));
        },
        setField: (r, f, value) => {
          const p = pos(r);
          setStaged((st) => {
            if (p.ins == null) return stageField(st, p.row!, f, value, loaded[p.row!]);
            const next = { ...st.inserts[p.ins] };
            if (value === undefined) delete next[f];
            else next[f] = value;
            return setInsert(st, p.ins, next);
          });
        },
        openEditor: (r) => {
          const p = pos(r);
          if (p.ins != null) setEditor({ title: "New document", doc: staged.inserts[p.ins], apply: (d) => setStaged((st) => setInsert(st, p.ins!, d)) });
          else {
            const orig = loaded[p.row!];
            setEditor({ title: "Edit document", doc: viewDocs[r], lockedId: orig._id, apply: (d) => setStaged((st) => stageDocument(st, p.row!, d, orig)) });
          }
        },
        toggleDelete: (r) => {
          const p = pos(r);
          setStaged((st) => (p.ins != null ? dropInsert(st, p.ins) : toggleDelete(st, p.row!)));
        },
        duplicate: (r) => {
          const { _id, ...rest } = viewDocs[r];
          void _id;
          setStaged((st) => addInsert(st, rest));
        },
        label: (r) => (r < nIns ? "new" : `#${skip + r - nIns + 1}`),
      }
    : undefined;

  const save = async (review = false) => {
    if (saving || !count) return;
    const edits = toMongoEdits(staged, loaded);
    const dels = staged.deletes.length;
    if (review || dels) {
      const ok = await confirm({
        title: dels ? `Delete ${dels} document${dels > 1 ? "s" : ""}?` : "Review changes",
        message: `${edits.length} change${edits.length > 1 ? "s" : ""} to ${target.db}.${target.collection}.`,
        detail: previewEdits(target.collection, edits),
        action: "Save",
      });
      if (!ok) return;
    }
    setSaving(true);
    setSaveMsg(undefined);
    try {
      const r = await client.call<{ updated: number; deleted: number; inserted: number; atomic: boolean; saved?: number; error?: string }>({ op: "applyEdits", ...target, edits });
      setStaged(EMPTY_MONGO);
      await find({ skip });
      const parts = [r.updated && `${r.updated} updated`, r.inserted && `${r.inserted} added`, r.deleted && `${r.deleted} deleted`].filter(Boolean).join(", ");
      setSaveMsg(
        r.error
          ? { text: `Saved ${r.saved} of ${edits.length} (${parts}); stopped: ${r.error}. This server has no transactions, so the rest were not saved.`, error: true }
          : { text: `Saved · ${parts}` },
      );
    } catch (e) {
      setSaveMsg({ text: asApiError(e).message, error: true });
    } finally {
      setSaving(false);
    }
  };

  /** Paging, sorting, filtering and refreshing drop staged changes: ask first. */
  const guard = async (fn: () => void) => {
    if (count && !(await confirm({ title: "Discard changes", message: `Discard ${count} unsaved change${count > 1 ? "s" : ""}?`, action: "Discard" }))) return;
    setStaged(EMPTY_MONGO);
    fn();
  };

  const dirtyRef = useRef(onDirtyChange);
  dirtyRef.current = onDirtyChange;
  useEffect(() => {
    dirtyRef.current?.(count > 0);
  }, [count]);
  useEffect(() => () => dirtyRef.current?.(false), []);

  useEffect(() => {
    // Only the visible tab saves: hidden connection tabs stay mounted.
    if (!count || !active) return;
    const onKey = (e: KeyboardEvent) => {
      if (mod(e) && e.key === "s") {
        e.preventDefault();
        void save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  const ps = parseQuery(sort);
  const exporter = useExport(client);
  /** Every document matching the filter and sort as typed (not only this page). */
  const exportAll = () => {
    const f = parseQuery(filter);
    if (!f.ok || !ps.ok) return;
    void exporter.start({ op: "exportFind", ...target, filter: f.json, sort: sort.trim() ? ps.json : "" }, "json", `${target.collection}${filtered ? "-matches" : ""}`);
  };

  const find = async (o: { filter?: string; sort?: string; skip?: number; limit?: number } = {}) => {
    if (running) return;
    const f = parseQuery(o.filter ?? filter);
    const so = parseQuery(o.sort ?? sort);
    if (!f.ok || !so.ok) return;
    const nextSkip = o.skip ?? 0;
    setRunning(true);
    setError(undefined);
    try {
      const sortJson = (o.sort ?? sort).trim() ? so.json : "";
      setResult(await client.call<FindResult>({ op: "find", ...target, filter: f.json, sort: sortJson, limit: o.limit ?? limit, skip: nextSkip }));
      setSkip(nextSkip);
    } catch (e) {
      setError(asApiError(e).message);
    } finally {
      setRunning(false);
    }
  };

  // Run what the inputs show: a restored filter draft must not sit above unfiltered results.
  useEffect(() => {
    find();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const columns = (schema?.fields ?? []).map((f) => ({ name: f.path, type: f.types[0] }));
  const shown = result?.documents.length ?? 0;
  const total = result?.total;
  const hasNext = total != null ? skip + shown < total : shown === limit;
  const filtered = !!filter.trim() && filter.trim() !== "{}";

  return (
    <>
      <div
        className="qbar"
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") {
            e.preventDefault();
            void guard(() => find());
          }
        }}
      >
        <label className={`qfield grow${pf.ok ? "" : " bad"}`}>
          <span className="qlabel">Filter</span>
          <input className="mono" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="{ status: 'active', age: { $gt: 30 } }" spellCheck={false} aria-label="Filter" />
          {filtered && (
            <button className="qclear" aria-label="Clear filter" title="Clear filter" onClick={() => guard(() => (setFilter(""), find({ filter: "" })))}>
              <X size={11} />
            </button>
          )}
        </label>
        <label className={`qfield sort${ps.ok ? "" : " bad"}`}>
          <span className="qlabel">Sort</span>
          <input className="mono" value={sort} onChange={(e) => setSort(e.target.value)} placeholder="{ _id: -1 }" spellCheck={false} aria-label="Sort" />
        </label>
        <select value={limit} onChange={(e) => { const n = Number(e.target.value); void guard(() => (setLimit(n), find({ limit: n }))); }} aria-label="Limit" title="Documents per page">
          {[...new Set([...LIMITS, limit])].sort((a, b) => a - b).map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
        {writable && (
          <button className="icon-btn" onClick={() => setEditor({ title: "New document", apply: (d) => setStaged((st) => addInsert(st, d)) })} aria-label="Add document" title="Add a document">
            <FilePlus2 size={14} />
          </button>
        )}
        {writable && (
          <button className="icon-btn" onClick={() => setImporting(true)} aria-label="Import documents" title="Import documents from a CSV or JSON file">
            <FileUp size={14} />
          </button>
        )}
        <button className={`icon-btn${builder ? " on" : ""}`} onClick={() => setBuilder(!builder)} aria-pressed={builder} aria-label="Filter builder" title="Build a filter from fields">
          <SlidersHorizontal size={14} />
        </button>
        {running ? (
          <button className="btn sm danger" onClick={() => client.cancel()}>
            <Loader2 size={13} className="spin" /> Cancel
          </button>
        ) : (
          <button className="btn primary sm" onClick={() => guard(() => find())} disabled={!pf.ok || !ps.ok}>
            <Play size={12} /> Find <Kbd>↵</Kbd>
          </button>
        )}
        {tools && <span className="qbar-tools">{tools}</span>}
      </div>
      {(!pf.ok || !ps.ok) && (
        <div className="qbar-err" role="alert">
          {!pf.ok ? `Filter: ${pf.error}` : `Sort: ${!ps.ok && ps.error}`}
        </div>
      )}
      {builder && (
        <FilterBar
          columns={columns}
          allowRaw={false}
          onApply={(applied) => {
            const json = JSON.stringify(toMongoFilter(applied, types));
            setFilter(json === "{}" ? "" : json);
            void guard(() => find({ filter: json }));
          }}
        />
      )}
      {error ? (
        <div className="status error page-inset">{error}</div>
      ) : result ? (
        <DocsView
          docs={viewDocs}
          view={layout}
          sort={sortKeys(sort)}
          onSort={(k) => {
            const t = sortText(k);
            void guard(() => (setSort(t), find({ sort: t })));
          }}
          editing={editing}
          widths={widths}
        />
      ) : (
        <GridSkeleton label="Loading documents…" />
      )}
      {dialog}
      {importing && (
        <ImportDialog client={client} target={{ kind: "collection", db: target.db, collection: target.collection }} onClose={() => setImporting(false)} onImported={() => void find({ skip })} />
      )}
      {editor && <DocEditor title={editor.title} doc={editor.doc} lockedId={editor.lockedId} onApply={editor.apply} onClose={() => setEditor(undefined)} />}
      {saveMsg && !count && (
        <div className={`edit-bar${saveMsg.error ? "" : " saved"}`} role="status">
          <span className={saveMsg.error ? "err" : undefined}>{saveMsg.text}</span>
          <span className="spacer" />
          <button className="icon-btn sm" onClick={() => setSaveMsg(undefined)} aria-label="Dismiss">
            <X size={12} />
          </button>
        </div>
      )}
      {count > 0 && (
        <div className="edit-bar" role="status">
          <b>
            {count} unsaved change{count === 1 ? "" : "s"}
          </b>
          {saveMsg?.error && <span className="err">{saveMsg.text}</span>}
          <span className="spacer" />
          <button className="btn ghost sm" onClick={() => (setStaged(EMPTY_MONGO), setSaveMsg(undefined))} disabled={saving}>
            Discard
          </button>
          <button className="btn ghost sm" onClick={() => save(true)} disabled={saving}>
            Review
          </button>
          <button className="btn primary sm" onClick={() => save()} disabled={saving}>
            {saving && <Loader2 size={12} className="spin" />} Save <Kbd>⌘S</Kbd>
          </button>
        </div>
      )}
      <ExportStatus x={exporter} />
      <footer className="statusbar">
        {result && !error && (
          <span>
            {shown ? `${(skip + 1).toLocaleString()}–${(skip + shown).toLocaleString()}` : "0"}
            {total != null && ` of ${total.toLocaleString()}`}
            {filtered && " matching"} · {result.elapsedMs} ms
          </span>
        )}
        <span className="spacer" />
        {schema && <span className="muted">{schema.fields.length} fields sampled</span>}
        {result && !error && <ExportAllButton x={exporter} formats={["json"]} label={filtered ? "Export all matches" : "Export all"} onExport={exportAll} />}
        <button className="icon-btn sm" disabled={skip === 0 || running} onClick={() => guard(() => find({ skip: Math.max(0, skip - limit) }))} aria-label="Previous page">
          <ChevronLeft size={14} />
        </button>
        <button className="icon-btn sm" disabled={!hasNext || running} onClick={() => guard(() => find({ skip: skip + limit }))} aria-label="Next page">
          <ChevronRight size={14} />
        </button>
      </footer>
    </>
  );
}

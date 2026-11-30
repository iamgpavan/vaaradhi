import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Eye, Gauge, Loader2, Network, Play, Plus, Search, Trash2 } from "lucide-react";
import { asApiError, type TreeNode } from "../api";
import { DataGrid } from "../grid/DataGrid";
import { Inspector } from "../grid/Inspector";
import { JsonTree } from "../mongo/JsonTree";
import { documentsToGrid, toMongoFilter, type FieldTypes } from "../mongo/mongoFilter";
import { FilterBar } from "../pg/FilterBar";
import { OverviewDoc } from "../pg/OverviewDoc";
import { Splitter } from "../Splitter";
import { PANES, usePaneWidth } from "../pane";
import type { SessionClient } from "../session";
import { uid } from "../id";
import { useDraft } from "../useDraft";
import { Tree } from "../Tree";
import { Kbd, Loading, WriteLock } from "../ui";

// Loaded on first use, as in SQL connections.
const DiagramDoc = lazy(() => import("../pg/diagram/DiagramDoc"));

type Doc = Record<string, unknown>;
interface FindResult {
  documents: Doc[];
  total: number | null;
  elapsedMs: number;
}
interface Schema {
  sampled: number;
  fields: { path: string; types: string[]; frequency: number }[];
}
interface IndexInfo {
  name: string | null;
  keys: Doc;
  unique: boolean;
  sparse: boolean;
  ttlSeconds: number | null;
}

type Target = { db: string; collection: string };

/** What the main pane shows: one collection, or a server-wide view. */
type View = { kind: "collection"; target: Target } | { kind: "overview" } | { kind: "diagram" };

export function MongoWorkspace({ client }: { client: SessionClient; header?: React.ReactNode; active?: boolean }) {
  const [view, setView] = useState<View>();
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
          <input value={treeFilter} onChange={(e) => setTreeFilter(e.target.value)} placeholder="Filter collections" spellCheck={false} />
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
          <CollectionView key={`${target.db}.${target.collection}`} client={client} target={target} />
        ) : (
          <div className="result-empty muted">Pick a collection</div>
        )}
      </section>
    </div>
  );
}

function CollectionView({ client, target }: { client: SessionClient; target: Target }) {
  const [mode, setMode] = useState<"documents" | "aggregate" | "schema" | "indexes">("documents");
  const [schema, setSchema] = useState<Schema>();

  useEffect(() => {
    client
      .call<Schema>({ op: "sampleSchema", ...target })
      .then(setSchema)
      .catch(() => setSchema({ sampled: 0, fields: [] }));
  }, [client, target]);

  const types: FieldTypes = useMemo(() => Object.fromEntries((schema?.fields ?? []).map((f) => [f.path, f.types])), [schema]);

  return (
    <div className="doc">
      <div className="doc-toolbar">
        <div className="seg">
          {(["documents", "aggregate", "schema", "indexes"] as const).map((m) => (
            <button key={m} className={mode === m ? "on" : ""} onClick={() => setMode(m)}>
              {m[0].toUpperCase() + m.slice(1)}
            </button>
          ))}
        </div>
        <span className="doc-title mono">
          {target.db}.<b>{target.collection}</b>
        </span>
        <WriteLock client={client} />
      </div>
      {mode === "documents" && (
        // Keyed per collection so its drafts (filter, sort, limit) are read for that collection, not carried over.
        <Documents key={`${target.db}.${target.collection}`} client={client} target={target} schema={schema} types={types} />
      )}
      {mode === "aggregate" && <Aggregate client={client} target={target} />}
      {mode === "schema" && <SchemaView schema={schema} />}
      {mode === "indexes" && <Indexes client={client} target={target} />}
    </div>
  );
}

function DocsView({ docs }: { docs: Doc[] }) {
  const [view, setView] = useState<"table" | "json" | "tree">("table");
  const [selected, setSelected] = useState<number>();
  const grid = useMemo(() => documentsToGrid(docs), [docs]);
  return (
    <>
      <div className="view-switch">
        <div className="seg small">
          {(["table", "json", "tree"] as const).map((v) => (
            <button key={v} className={view === v ? "on" : ""} onClick={() => setView(v)}>
              {v}
            </button>
          ))}
        </div>
      </div>
      <div className="doc-body">
        <div className="doc-main">
          {docs.length === 0 ? (
            <div className="result-empty muted">No documents</div>
          ) : view === "table" ? (
            <DataGrid columns={grid.columns} rows={grid.rows} selected={selected} onSelect={setSelected} />
          ) : (
            <div className="docs">
              {docs.map((d, i) =>
                view === "json" ? (
                  <pre key={i} className="doc-card">
                    {JSON.stringify(d, null, 2)}
                  </pre>
                ) : (
                  <div key={i} className="doc tree-doc">
                    <JsonTree doc={d} />
                  </div>
                ),
              )}
            </div>
          )}
        </div>
        {view === "table" && selected != null && grid.rows[selected] && (
          <Inspector columns={grid.columns} row={grid.rows[selected]} onClose={() => setSelected(undefined)} />
        )}
      </div>
    </>
  );
}

export function Documents({ client, target, schema, types }: { client: SessionClient; target: Target; schema?: Schema; types: FieldTypes }) {
  const at = `${target.db}.${target.collection}`;
  const [filter, setFilter] = useDraft(client, `mongo:filter:${at}`, "{}");
  const [sort, setSort] = useDraft(client, `mongo:sort:${at}`, "");
  const [limit, setLimit] = useDraft(client, `mongo:limit:${at}`, 50);
  const [result, setResult] = useState<FindResult>();
  const [error, setError] = useState<string>();
  const [running, setRunning] = useState(false);

  const find = async (f = filter) => {
    if (running) return;
    setRunning(true);
    setError(undefined);
    try {
      setResult(await client.call<FindResult>({ op: "find", ...target, filter: f, sort, limit }));
    } catch (e) {
      setError(asApiError(e).message);
    } finally {
      setRunning(false);
    }
  };

  // Run what the inputs show: a restored filter draft must not sit above unfiltered results.
  useEffect(() => {
    find(filter);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const columns = (schema?.fields ?? []).map((f) => ({ name: f.path, type: f.types[0] }));

  return (
    <>
      <FilterBar
        columns={columns}
        allowRaw={false}
        onApply={(applied) => {
          const json = JSON.stringify(toMongoFilter(applied, types));
          setFilter(json);
          find(json);
        }}
      />
      <div
        className="find-bar"
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            find();
          }
        }}
      >
        <label className="find-field grow">
          <span>Filter (extended JSON)</span>
          <input className="mono" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder='{ "status": "active" }' spellCheck={false} />
        </label>
        <label className="find-field">
          <span>Sort</span>
          <input className="mono" value={sort} onChange={(e) => setSort(e.target.value)} placeholder='{ "_id": -1 }' spellCheck={false} />
        </label>
        <label className="find-field narrow">
          <span>Limit</span>
          <input type="number" value={limit} min={1} max={1000} onChange={(e) => setLimit(Number(e.target.value) || 50)} />
        </label>
        {running ? (
          <button className="btn sm danger" onClick={() => client.cancel()}>
            <Loader2 size={13} className="spin" /> Cancel
          </button>
        ) : (
          <button className="btn primary sm" onClick={() => find()}>
            <Play size={12} /> Find <Kbd>↵</Kbd>
          </button>
        )}
      </div>
      {error ? (
        <div className="status error page-inset">{error}</div>
      ) : result ? (
        <DocsView docs={result.documents} />
      ) : (
        <Loading label="Loading documents…" />
      )}
      <footer className="statusbar">
        {result && !error && (
          <span>
            {result.documents.length}
            {result.total != null && ` of ${result.total.toLocaleString()}`} · {result.elapsedMs} ms
          </span>
        )}
        <span className="spacer" />
        {schema && <span className="muted">{schema.fields.length} fields sampled from {schema.sampled} docs</span>}
      </footer>
    </>
  );
}

const STAGES = ["$match", "$project", "$addFields", "$group", "$sort", "$limit", "$skip", "$unwind", "$lookup", "$count", "$sortByCount", "$facet", "$replaceRoot", "$sample"];
const STAGE_HINT: Record<string, string> = {
  $match: '{ "status": "active" }',
  $project: '{ "name": 1, "_id": 0 }',
  $group: '{ "_id": "$status", "n": { "$sum": 1 } }',
  $sort: '{ "createdAt": -1 }',
  $limit: "10",
  $skip: "10",
  $unwind: '"$items"',
  $lookup: '{ "from": "users", "localField": "userId", "foreignField": "_id", "as": "user" }',
  $count: '"total"',
  $sortByCount: '"$status"',
};

interface Stage {
  id: string;
  op: string;
  body: string;
  enabled: boolean;
}

function Aggregate({ client, target }: { client: SessionClient; target: Target }) {
  const [stages, setStages] = useDraft<Stage[]>(client, `mongo:pipeline:${target.db}.${target.collection}`, () => [{ id: uid("st"), op: "$match", body: "{}", enabled: true }]);
  const [result, setResult] = useState<{ docs: Doc[]; upTo: number; elapsedMs: number }>();
  const [error, setError] = useState<string>();
  const [running, setRunning] = useState(false);

  const update = (id: string, patch: Partial<Stage>) => setStages((s) => s.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  const move = (i: number, d: number) =>
    setStages((s) => {
      const n = [...s];
      const j = i + d;
      if (j < 0 || j >= n.length) return s;
      [n[i], n[j]] = [n[j], n[i]];
      return n;
    });

  const run = async (upTo = stages.length - 1) => {
    setRunning(true);
    setError(undefined);
    try {
      const parts = stages
        .slice(0, upTo + 1)
        .filter((s) => s.enabled)
        .map((s) => `{${JSON.stringify(s.op)}: ${s.body.trim() || "{}"}}`);
      const r = await client.call<{ documents: Doc[]; elapsedMs: number }>({ op: "aggregate", ...target, pipeline: `[${parts.join(",")}]`, limit: 100 });
      setResult({ docs: r.documents, upTo, elapsedMs: r.elapsedMs });
    } catch (e) {
      setError(asApiError(e).message);
    } finally {
      setRunning(false);
    }
  };

  return (
    <>
      <div className="pipeline">
        {stages.map((s, i) => (
          <div key={s.id} className={`stage ${s.enabled ? "" : "disabled"} ${result?.upTo === i ? "previewed" : ""}`}>
            <div className="stage-head">
              <span className="stage-num">{i + 1}</span>
              <select value={s.op} onChange={(e) => update(s.id, { op: e.target.value, body: STAGE_HINT[e.target.value] ?? "{}" })}>
                {STAGES.map((o) => (
                  <option key={o}>{o}</option>
                ))}
              </select>
              <label className="toggle small" title="Enable stage">
                <input type="checkbox" checked={s.enabled} onChange={(e) => update(s.id, { enabled: e.target.checked })} />
                <span className="switch" />
              </label>
              <span className="spacer" />
              <button className="icon-btn sm" onClick={() => run(i)} title="Preview output of this stage" disabled={running}>
                <Eye size={12} />
              </button>
              <button className="icon-btn sm" onClick={() => move(i, -1)} disabled={i === 0} aria-label="Move up">
                <ArrowUp size={12} />
              </button>
              <button className="icon-btn sm" onClick={() => move(i, 1)} disabled={i === stages.length - 1} aria-label="Move down">
                <ArrowDown size={12} />
              </button>
              <button className="icon-btn sm" onClick={() => setStages((x) => x.filter((y) => y.id !== s.id))} disabled={stages.length === 1} aria-label="Remove stage">
                <Trash2 size={12} />
              </button>
            </div>
            <textarea
              className="stage-body mono"
              value={s.body}
              onChange={(e) => update(s.id, { body: e.target.value })}
              spellCheck={false}
              placeholder={STAGE_HINT[s.op]}
              rows={Math.min(8, Math.max(2, s.body.split("\n").length))}
            />
          </div>
        ))}
        <div className="pipeline-actions">
          <button className="btn ghost sm" onClick={() => setStages((s) => [...s, { id: uid("st"), op: "$project", body: STAGE_HINT.$project, enabled: true }])}>
            <Plus size={12} /> Stage
          </button>
          <span className="muted small">Read-only: $out and $merge are blocked</span>
          <span className="spacer" />
          <button className="btn primary sm" onClick={() => run()} disabled={running}>
            {running ? <Loader2 size={13} className="spin" /> : <Play size={12} />} Run pipeline
          </button>
        </div>
      </div>
      {error ? (
        <div className="status error page-inset">{error}</div>
      ) : result ? (
        <>
          <div className="result-bar">
            <span className="result-title">{result.upTo === stages.length - 1 ? "Output" : `After stage ${result.upTo + 1}`}</span>
            <span className="result-meta">
              {result.docs.length} docs · {result.elapsedMs} ms
            </span>
          </div>
          <DocsView docs={result.docs} />
        </>
      ) : (
        <div className="result-empty muted">Build a pipeline and run it, or preview any stage with the eye icon.</div>
      )}
    </>
  );
}

function SchemaView({ schema }: { schema?: Schema }) {
  if (!schema)
    return (
      <Loading label="Sampling documents…" />
    );
  if (!schema.fields.length) return <div className="result-empty muted">No documents to sample</div>;
  return (
    <div className="structure">
      <div className="structure-meta muted">Sampled {schema.sampled} random documents</div>
      <table className="grid kv structure-table">
        <thead>
          <tr>
            <th>Field</th>
            <th>Types</th>
            <th>Present in</th>
          </tr>
        </thead>
        <tbody>
          {schema.fields.map((f) => (
            <tr key={f.path}>
              <td className="mono" style={{ paddingLeft: 12 + (f.path.split(".").length - 1) * 14 }}>
                {f.path.split(".").pop()}
              </td>
              <td>
                {f.types.map((t) => (
                  <span key={t} className={`type-tag t-${t}`}>
                    {t}
                  </span>
                ))}
              </td>
              <td>
                <div className="freq">
                  <div className="freq-bar" style={{ width: `${Math.round(f.frequency * 100)}%` }} />
                  <span>{Math.round(f.frequency * 100)}%</span>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Indexes({ client, target }: { client: SessionClient; target: Target }) {
  const [list, setList] = useState<IndexInfo[]>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    client
      .call<IndexInfo[]>({ op: "indexes", ...target })
      .then(setList)
      .catch((e) => setError(asApiError(e).message));
  }, [client, target]);
  if (error) return <div className="status error page-inset">{error}</div>;
  if (!list)
    return (
      <Loading label="Loading indexes…" />
    );
  return (
    <div className="structure">
      <ul className="def-list">
        {list.map((ix) => (
          <li key={ix.name ?? JSON.stringify(ix.keys)}>
            <b>{ix.name}</b>
            {ix.unique && <span className="tag">unique</span>}
            {ix.sparse && <span className="tag">sparse</span>}
            {ix.ttlSeconds != null && <span className="tag">ttl {ix.ttlSeconds}s</span>}
            <code>{JSON.stringify(ix.keys)}</code>
          </li>
        ))}
      </ul>
    </div>
  );
}

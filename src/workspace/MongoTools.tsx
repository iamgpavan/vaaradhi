import { useEffect, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Eye, Loader2, Play, Plus, Trash2 } from "lucide-react";
import { asApiError } from "../api";
import type { SessionClient } from "../session";
import { uid } from "../id";
import { useDraft } from "../useDraft";
import { ErrorState, Loading } from "../ui";
import type { Doc, IndexInfo, Schema, Target } from "./mongoTypes";
import { DocsView, type DocsLayout } from "./MongoDocsView";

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

export function Aggregate({ client, target, layout, onDocs, tools }: { client: SessionClient; target: Target; layout: DocsLayout; onDocs: (docs: Doc[]) => void; tools?: ReactNode }) {
  const [stages, setStages] = useDraft<Stage[]>(client, `mongo:pipeline:${target.db}.${target.collection}`, () => [{ id: uid("st"), op: "$match", body: "{}", enabled: true }]);
  const [result, setResult] = useState<{ docs: Doc[]; upTo: number; elapsedMs: number }>();
  useEffect(() => onDocs(result?.docs ?? []), [result, onDocs]);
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
              <button className="icon-btn sm" onClick={() => run(i)} title="Preview output of this stage" aria-label="Preview output of this stage" disabled={running}>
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
            <span className="spacer" />
            {tools}
          </div>
          <DocsView docs={result.docs} view={layout} />
        </>
      ) : (
        <div className="result-empty muted">Build a pipeline and run it, or preview any stage with the eye icon.</div>
      )}
    </>
  );
}

export function SchemaView({ schema, error }: { schema?: Schema; error?: string }) {
  if (error) return <div className="status error page-inset">Could not sample documents: {error}</div>;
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

export function Indexes({ client, target }: { client: SessionClient; target: Target }) {
  const [list, setList] = useState<IndexInfo[]>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setError(undefined);
    client
      .call<IndexInfo[]>({ op: "indexes", ...target })
      .then(setList)
      .catch((e) => setError(asApiError(e).message));
  }, [client, target, attempt]);
  if (error) return <ErrorState message={error} onRetry={() => setAttempt((n) => n + 1)} />;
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

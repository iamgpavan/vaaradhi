import { useCallback, useState } from "react";
import { Loader2, Play, Search } from "lucide-react";
import { asApiError, type TreeNode } from "../api";
import type { SessionClient } from "../session";
import { Tree } from "../Tree";
import { Kbd } from "../ui";

interface FindResult {
  documents: unknown[];
  total: number | null;
  elapsedMs: number;
}

export function MongoWorkspace({ client }: { client: SessionClient }) {
  const [target, setTarget] = useState<{ db: string; collection: string }>();
  const [filter, setFilter] = useState("{}");
  const [sort, setSort] = useState("");
  const [limit, setLimit] = useState(50);
  const [result, setResult] = useState<FindResult>();
  const [error, setError] = useState<string>();
  const [running, setRunning] = useState(false);
  const [treeFilter, setTreeFilter] = useState("");

  const load = useCallback(
    (path: string[]) => client.call<TreeNode[]>({ op: "browse", path }),
    [client],
  );

  const find = async (t = target, f = filter) => {
    if (!t || running) return;
    setRunning(true);
    setError(undefined);
    try {
      setResult(await client.call<FindResult>({ op: "find", ...t, filter: f, sort, limit }));
    } catch (e) {
      setError(asApiError(e).message);
    } finally {
      setRunning(false);
    }
  };

  const onOpen = (path: string[]) => {
    if (path.length !== 2) return;
    const t = { db: path[0], collection: path[1] };
    setTarget(t);
    setFilter("{}");
    setResult(undefined);
    find(t, "{}");
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey || !(e.target instanceof HTMLTextAreaElement))) {
      e.preventDefault();
      find();
    }
  };

  return (
    <div className="ws">
      <aside className="ws-side">
        <div className="ws-filter">
          <Search size={12} />
          <input value={treeFilter} onChange={(e) => setTreeFilter(e.target.value)} placeholder="Filter collections" spellCheck={false} />
        </div>
        <Tree load={load} onOpen={onOpen} selected={target ? `${target.db}\u0000${target.collection}` : undefined} filter={treeFilter} />
      </aside>
      <section className="ws-main">
        {!target ? (
          <div className="result-empty muted">Pick a collection</div>
        ) : (
          <>
            <div className="find-bar" onKeyDown={onKey}>
              <span className="find-target mono">
                {target.db}.<b>{target.collection}</b>
              </span>
              <label className="find-field grow">
                <span>Filter</span>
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
            <div className="result-pane">
              <div className="result-bar">
                <span className="result-title">Documents</span>
                {result && !error && (
                  <span className="result-meta">
                    {result.documents.length}
                    {result.total != null && ` of ${result.total.toLocaleString()}`} · {result.elapsedMs} ms
                  </span>
                )}
              </div>
              {error ? (
                <div className="status error page-inset">{error}</div>
              ) : (
                <div className="docs">
                  {result?.documents.map((d, i) => (
                    <pre key={i} className="doc">
                      {JSON.stringify(d, null, 2)}
                    </pre>
                  ))}
                  {result && result.documents.length === 0 && <div className="result-empty muted">No documents</div>}
                </div>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}

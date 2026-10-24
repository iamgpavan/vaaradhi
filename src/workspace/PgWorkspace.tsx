import { useCallback, useEffect, useState } from "react";
import { Loader2, Play, Search } from "lucide-react";
import { asApiError, type Op, type ResultSet, type TreeNode } from "../api";
import type { SessionClient } from "../session";
import { ResultGrid, ResultMeta } from "../ResultGrid";
import { Tree } from "../Tree";
import { Kbd } from "../ui";
import { Editor } from "./Editor";

const quote = (s: string) => `"${s.replace(/"/g, '""')}"`;

interface Props {
  client: SessionClient;
  active: boolean;
  /** Rendered above the object tree (the database picker). */
  header?: React.ReactNode;
}

export function PgWorkspace({ client, active, header }: Props) {
  const [sql, setSql] = useState("SELECT now();");
  const [result, setResult] = useState<ResultSet>();
  const [error, setError] = useState<string>();
  const [running, setRunning] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [filter, setFilter] = useState("");

  const load = useCallback(
    (path: string[]) => client.call<TreeNode[]>({ op: "browse", path }),
    [client],
  );

  const exec = async (op: Op) => {
    setRunning(true);
    setError(undefined);
    try {
      setResult(await client.call<ResultSet>(op));
    } catch (e) {
      setError(asApiError(e).message);
    } finally {
      setRunning(false);
    }
  };

  const run = () => !running && sql.trim() && exec({ op: "query", text: sql });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (active && e.metaKey && e.key === "." && running) {
        e.preventDefault();
        client.cancel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [running, client, active]);

  const onOpen = (path: string[], node: TreeNode) => {
    setSelected(path.join("\u0000"));
    if (path.length === 2 && node.kind !== "column") {
      const [schema, table] = path;
      setSql(`SELECT * FROM ${quote(schema)}.${quote(table)} LIMIT 200;`);
      exec({ op: "preview", schema, table });
    }
  };

  return (
    <div className="ws">
      <aside className="ws-side">
        {header && <div className="ws-side-head">{header}</div>}
        <div className="ws-filter">
          <Search size={12} />
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter tables" spellCheck={false} />
        </div>
        <Tree load={load} onOpen={onOpen} selected={selected} filter={filter} />
      </aside>
      <section className="ws-main">
        <div className="editor-pane">
          <Editor value={sql} onChange={setSql} onRun={run} placeholder="Write SQL…" />
          <div className="editor-bar">
            {client.readOnly && <span className="muted small">Read-only · one statement per run</span>}
            <span className="spacer" />
            {running ? (
              <button className="btn sm danger" onClick={() => client.cancel()} title="Cancel (⌘.)">
                <Loader2 size={13} className="spin" /> Cancel
              </button>
            ) : (
              <button className="btn primary sm" onClick={run}>
                <Play size={12} /> Run <Kbd>⌘↵</Kbd>
              </button>
            )}
          </div>
        </div>
        <div className="result-pane">
          <div className="result-bar">
            <span className="result-title">Results</span>
            {result && !error && <ResultMeta result={result} />}
          </div>
          {error ? (
            <div className="status error page-inset">{error}</div>
          ) : result ? (
            <ResultGrid result={result} />
          ) : (
            <div className="result-empty muted">Run a query or pick a table</div>
          )}
        </div>
      </section>
    </div>
  );
}

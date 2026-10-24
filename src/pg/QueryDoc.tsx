import { useEffect, useState } from "react";
import { Loader2, Play } from "lucide-react";
import { asApiError, type ResultSet } from "../api";
import { DataGrid } from "../grid/DataGrid";
import { Inspector } from "../grid/Inspector";
import type { SessionClient } from "../session";
import { Kbd } from "../ui";
import { Editor } from "../workspace/Editor";

interface Props {
  client: SessionClient;
  active: boolean;
  sql: string;
  onSqlChange: (sql: string) => void;
}

export function QueryDoc({ client, active, sql, onSqlChange }: Props) {
  const [result, setResult] = useState<ResultSet>();
  const [error, setError] = useState<string>();
  const [running, setRunning] = useState(false);
  const [selected, setSelected] = useState<number>();

  const run = async () => {
    if (running || !sql.trim()) return;
    setRunning(true);
    setError(undefined);
    setSelected(undefined);
    try {
      setResult(await client.call<ResultSet>({ op: "query", text: sql }));
    } catch (e) {
      setError(asApiError(e).message);
    } finally {
      setRunning(false);
    }
  };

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

  const columns = result?.columns.map((name) => ({ name })) ?? [];

  return (
    <div className="doc">
      <div className="editor-pane">
        <Editor value={sql} onChange={onSqlChange} onRun={run} placeholder="Write SQL…  ⌘↵ to run" />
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
      <div className="doc-body">
        <div className="doc-main">
          {error ? (
            <div className="status error page-inset">{error}</div>
          ) : !result ? (
            <div className="result-empty muted">Run a query to see results</div>
          ) : result.columns.length === 0 ? (
            <div className="result-empty">{result.affected != null ? `${result.affected} row${result.affected === 1 ? "" : "s"} affected` : "Done"}</div>
          ) : (
            <DataGrid columns={columns} rows={result.rows} selected={selected} onSelect={setSelected} />
          )}
        </div>
        {result && selected != null && result.rows[selected] && (
          <Inspector columns={columns} row={result.rows[selected]} onClose={() => setSelected(undefined)} />
        )}
      </div>
      <footer className="statusbar">
        {result && !error && (
          <span>
            {result.columns.length > 0 && (
              <>
                {result.rowCount.toLocaleString()} row{result.rowCount === 1 ? "" : "s"}
                {result.truncated && ` · showing first ${result.rows.length.toLocaleString()}`}
                {" · "}
              </>
            )}
            {result.elapsedMs} ms
          </span>
        )}
      </footer>
    </div>
  );
}

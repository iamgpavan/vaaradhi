import { ErrorState, WriteLock, Loading } from "../ui";
import { useEffect, useRef, useState } from "react";
import { ChevronRight, RefreshCw, Terminal } from "lucide-react";
import { asApiError } from "../api";
import { queryWithConfirm, useConfirm } from "../useConfirm";
import type { SessionClient } from "../session";
import { useDraft } from "../useDraft";
import { slowThreshold } from "./redisFormat";

interface SlowEntry {
  id: number;
  at: number;
  micros: number;
  command: string;
  client: string | null;
}

interface ConsoleLine {
  cmd: string;
  out?: unknown;
  error?: string;
}

interface SlowConfig {
  slowerThanMicros: number | null;
  maxLen: number | null;
}

export function Slowlog({ client }: { client: SessionClient }) {
  const [entries, setEntries] = useState<SlowEntry[]>();
  const [config, setConfig] = useState<SlowConfig>();
  const [error, setError] = useState<string>();
  const load = () => {
    // Settings are best-effort: managed Redis often blocks CONFIG.
    client
      .call<SlowConfig>({ op: "redisSlowlogConfig" })
      .then(setConfig)
      .catch(() => setConfig({ slowerThanMicros: null, maxLen: null }));
    setError(undefined);
    return client
      .call<SlowEntry[]>({ op: "redisSlowlog" })
      .then(setEntries)
      .catch((e) => setError(asApiError(e).message));
  };
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  if (error && !entries) return <ErrorState message={error} onRetry={() => void load()} />;
  if (!entries) return <Loading label="Loading slowlog…" />;
  const threshold = slowThreshold(config?.slowerThanMicros);
  const kept = config?.maxLen != null ? ` · server keeps ${config.maxLen}` : "";
  return (
    <div className="structure">
      <div className="pipeline-actions">
        <span className="muted small">
          {entries.length
            ? `Latest ${entries.length} ${entries.length === 1 ? "command" : "commands"} slower than ${threshold}${kept}`
            : `Commands slower than ${threshold} appear here${kept}`}
        </span>
        <span className="spacer" />
        <button className="btn sm" onClick={load}>
          <RefreshCw size={12} /> Refresh
        </button>
      </div>
      {error && <ErrorState message={error} inline />}
      {entries.length === 0 ? (
        <div className="result-empty muted">No slow commands logged yet</div>
      ) : (
        <table className="grid kv structure-table">
          <thead>
            <tr>
              <th>When</th>
              <th>Duration</th>
              <th>Command</th>
              <th>Client</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id}>
                <td>{new Date(e.at * 1000).toLocaleString()}</td>
                <td>{(e.micros / 1000).toFixed(2)} ms</td>
                <td className="mono">{e.command}</td>
                <td className="mono">{e.client ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function Console({ client }: { client: SessionClient }) {
  const { confirm, dialog } = useConfirm();
  const [cmd, setCmd] = useDraft(client, "redis:console:cmd", "");
  const [lines, setLines] = useState<ConsoleLine[]>([]);
  const [history, setHistory] = useDraft<string[]>(client, "redis:console:history", []);
  const [hIdx, setHIdx] = useState(-1);
  const [open, setOpen] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => endRef.current?.scrollIntoView({ block: "end" }), [lines]);

  const run = async () => {
    const text = cmd.trim();
    if (!text) return;
    setCmd("");
    setHistory((h) => [text, ...h].slice(0, 100));
    setHIdx(-1);
    try {
      const r = await queryWithConfirm<{ reply: unknown }>(client, text, confirm);
      setLines((l) => [...l, { cmd: text, out: r.reply }].slice(-200));
    } catch (e) {
      setLines((l) => [...l, { cmd: text, error: asApiError(e).message }].slice(-200));
    }
  };

  return (
    <div className={`console ${open ? "" : "closed"}`}>
      {dialog}
      <div className="result-bar console-head">
        <button className="console-toggle" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          <ChevronRight size={12} className={`chev ${open ? "open" : ""}`} />
          <span className="result-title">
            <Terminal size={12} /> Console
          </span>
        </button>
        <WriteLock client={client}>Read-only · read commands only</WriteLock>
      </div>
      {open && (
        <>
          <div className="console-out">
            {lines.map((l, i) => (
              <div key={i} className="console-line">
                <div className="console-cmd">› {l.cmd}</div>
                {l.error ? <div className="console-err">{l.error}</div> : <pre className="console-res">{typeof l.out === "string" ? l.out : JSON.stringify(l.out, null, 2)}</pre>}
              </div>
            ))}
            <div ref={endRef} />
          </div>
          <input
            className="console-in"
            value={cmd}
            onChange={(e) => setCmd(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") run();
              else if (e.key === "ArrowUp" && history.length) {
                e.preventDefault();
                const i = Math.min(hIdx + 1, history.length - 1);
                setHIdx(i);
                setCmd(history[i]);
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                const i = hIdx - 1;
                setHIdx(Math.max(i, -1));
                setCmd(i >= 0 ? history[i] : "");
              }
            }}
            placeholder="GET key · HGETALL key · TTL key"
            spellCheck={false}
            autoFocus
          />
        </>
      )}
    </div>
  );
}

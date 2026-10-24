import { useEffect, useRef, useState } from "react";
import { Clock, Loader2, RefreshCw, Search, Terminal } from "lucide-react";
import { asApiError } from "../api";
import type { SessionClient } from "../session";

interface KeyInfo {
  key: string;
  type: string;
  ttl: number;
}
interface ScanPage {
  cursor: string;
  keys: KeyInfo[];
}
interface KeyValue {
  key: string;
  type: string;
  ttl: number;
  size: number | null;
  value: unknown;
}
interface ConsoleLine {
  cmd: string;
  out?: unknown;
  error?: string;
}

const fmtTtl = (ms: number) => {
  if (ms < 0) return "no expiry";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
};

export function RedisWorkspace({ client, header }: { client: SessionClient; header?: React.ReactNode }) {
  const [pattern, setPattern] = useState("*");
  const [keys, setKeys] = useState<KeyInfo[]>([]);
  const [cursor, setCursor] = useState<string>("0");
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string>();
  const [selected, setSelected] = useState<KeyValue>();
  const [valueError, setValueError] = useState<string>();

  const scan = async (fresh: boolean) => {
    setScanning(true);
    setError(undefined);
    try {
      let c = fresh ? "0" : cursor;
      let found: KeyInfo[] = [];
      // SCAN may return few keys per page; keep going until we have a screenful or reach the end.
      do {
        const page = await client.call<ScanPage>({ op: "scan", pattern, cursor: c });
        found = found.concat(page.keys);
        c = page.cursor;
      } while (c !== "0" && found.length < 200);
      setKeys((prev) => (fresh ? found : prev.concat(found)));
      setCursor(c);
    } catch (e) {
      setError(asApiError(e).message);
    } finally {
      setScanning(false);
    }
  };

  useEffect(() => {
    scan(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  const open = async (key: string) => {
    setValueError(undefined);
    try {
      setSelected(await client.call<KeyValue>({ op: "getKey", key }));
    } catch (e) {
      setSelected(undefined);
      setValueError(asApiError(e).message);
    }
  };

  return (
    <div className="ws">
      <aside className="ws-side">
        {header && <div className="ws-side-head">{header}</div>}
        <form
          className="ws-filter"
          onSubmit={(e) => {
            e.preventDefault();
            scan(true);
          }}
        >
          <Search size={12} />
          <input value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder="Pattern, e.g. user:*" spellCheck={false} />
          <button type="submit" className="icon-btn sm" title="Scan" disabled={scanning}>
            {scanning ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
          </button>
        </form>
        <div className="key-list">
          {error && <div className="tree-msg error">{error}</div>}
          {keys.map((k) => (
            <button key={k.key} className={`key-item ${selected?.key === k.key ? "active" : ""}`} onClick={() => open(k.key)}>
              <span className={`type-tag t-${k.type}`}>{k.type}</span>
              <span className="tree-name">{k.key}</span>
            </button>
          ))}
          {!scanning && keys.length === 0 && !error && <div className="tree-msg muted">No keys match</div>}
          {cursor !== "0" && (
            <button className="load-more" onClick={() => scan(false)} disabled={scanning}>
              {scanning ? "Scanning…" : "Load more"}
            </button>
          )}
        </div>
      </aside>
      <section className="ws-main">
        <div className="value-pane">
          {valueError && <div className="status error page-inset">{valueError}</div>}
          {selected ? <ValueView v={selected} /> : !valueError && <div className="result-empty muted">Select a key</div>}
        </div>
        <Console client={client} />
      </section>
    </div>
  );
}

function ValueView({ v }: { v: KeyValue }) {
  return (
    <div className="value">
      <header className="value-head">
        <span className={`type-tag t-${v.type}`}>{v.type}</span>
        <h3 className="mono">{v.key}</h3>
        <span className="spacer" />
        {v.size != null && <span className="muted small">{v.type === "string" ? `${v.size} bytes` : `${v.size} items`}</span>}
        <span className="muted small ttl">
          <Clock size={12} /> {fmtTtl(v.ttl)}
        </span>
      </header>
      <div className="value-body">
        <Value type={v.type} value={v.value} />
      </div>
    </div>
  );
}

function Value({ type, value }: { type: string; value: unknown }) {
  if (type === "string") {
    const s = String(value ?? "");
    let pretty = s;
    try {
      pretty = JSON.stringify(JSON.parse(s), null, 2);
    } catch {
      /* not JSON */
    }
    return <pre className="code-block">{pretty}</pre>;
  }
  if (type === "hash" || type === "zset") {
    const pairs = (value as [string, string][]) ?? [];
    return (
      <table className="grid kv">
        <thead>
          <tr>
            <th>{type === "hash" ? "Field" : "Member"}</th>
            <th>{type === "hash" ? "Value" : "Score"}</th>
          </tr>
        </thead>
        <tbody>
          {pairs.map(([k, val], i) => (
            <tr key={i}>
              <td>{k}</td>
              <td>{val}</td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }
  if (type === "list" || type === "set") {
    const items = (value as string[]) ?? [];
    return (
      <table className="grid kv">
        <thead>
          <tr>
            <th className="rownum">{type === "list" ? "Index" : "#"}</th>
            <th>Value</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item, i) => (
            <tr key={i}>
              <td className="rownum">{i}</td>
              <td>{item}</td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }
  return <pre className="code-block">{JSON.stringify(value, null, 2)}</pre>;
}

function Console({ client }: { client: SessionClient }) {
  const [cmd, setCmd] = useState("");
  const [lines, setLines] = useState<ConsoleLine[]>([]);
  const [history, setHistory] = useState<string[]>([]);
  const [hIdx, setHIdx] = useState(-1);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => endRef.current?.scrollIntoView({ block: "end" }), [lines]);

  const run = async () => {
    const text = cmd.trim();
    if (!text) return;
    setCmd("");
    setHistory((h) => [text, ...h].slice(0, 100));
    setHIdx(-1);
    try {
      const r = await client.call<{ reply: unknown }>({ op: "query", text });
      setLines((l) => [...l, { cmd: text, out: r.reply }].slice(-200));
    } catch (e) {
      setLines((l) => [...l, { cmd: text, error: asApiError(e).message }].slice(-200));
    }
  };

  return (
    <div className="console">
      <div className="result-bar">
        <span className="result-title">
          <Terminal size={12} /> Console
        </span>
        {client.readOnly && <span className="muted small">Read-only · read commands only</span>}
      </div>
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
      />
    </div>
  );
}

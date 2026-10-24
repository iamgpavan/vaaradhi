import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Clock, Folder, HardDrive, ListTree, Loader2, RefreshCw, Rows3, Search, Terminal } from "lucide-react";
import { asApiError } from "../api";
import { queryWithConfirm, useConfirm } from "../Confirm";
import { JsonTree } from "../mongo/JsonTree";
import type { SessionClient } from "../session";
import { streamFields } from "./streamFields";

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
  memory: number | null;
  value: unknown;
}
interface ConsoleLine {
  cmd: string;
  out?: unknown;
  error?: string;
}
type Info = Record<string, Record<string, string>>;
interface SlowEntry {
  id: number;
  at: number;
  micros: number;
  command: string;
  client: string | null;
}

const TYPES = ["", "string", "hash", "list", "set", "zset", "stream"];
const SEP = ":";

const fmtTtl = (ms: number) => {
  if (ms < 0) return "no expiry";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
};
const fmtBytes = (n: number) => {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
};

export function RedisWorkspace({ client, header }: { client: SessionClient; header?: React.ReactNode }) {
  const [mode, setMode] = useState<"keys" | "server" | "slowlog">("keys");
  return (
    <div className="redis-ws">
      <div className="doc-toolbar">
        <div className="seg">
          <button className={mode === "keys" ? "on" : ""} onClick={() => setMode("keys")}>
            Keys
          </button>
          <button className={mode === "server" ? "on" : ""} onClick={() => setMode("server")}>
            Server
          </button>
          <button className={mode === "slowlog" ? "on" : ""} onClick={() => setMode("slowlog")}>
            Slow log
          </button>
        </div>
      </div>
      {mode === "keys" && <Keys client={client} header={header} />}
      {mode === "server" && <ServerInfo client={client} />}
      {mode === "slowlog" && <Slowlog client={client} />}
    </div>
  );
}

interface KeyFolder {
  name: string;
  path: string;
  folders: Map<string, KeyFolder>;
  keys: KeyInfo[];
  count: number;
}

export function buildTree(keys: KeyInfo[]): KeyFolder {
  const root: KeyFolder = { name: "", path: "", folders: new Map(), keys: [], count: 0 };
  for (const k of keys) {
    const parts = k.key.split(SEP);
    let node = root;
    node.count++;
    for (let i = 0; i < parts.length - 1 && i < 6; i++) {
      const path = parts.slice(0, i + 1).join(SEP);
      let next = node.folders.get(parts[i]);
      if (!next) {
        next = { name: parts[i], path, folders: new Map(), keys: [], count: 0 };
        node.folders.set(parts[i], next);
      }
      next.count++;
      node = next;
    }
    node.keys.push(k);
  }
  return root;
}

function Keys({ client, header }: { client: SessionClient; header?: React.ReactNode }) {
  const [pattern, setPattern] = useState("*");
  const [kind, setKind] = useState("");
  const [keys, setKeys] = useState<KeyInfo[]>([]);
  const [cursor, setCursor] = useState<string>("0");
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string>();
  const [selected, setSelected] = useState<KeyValue>();
  const [valueError, setValueError] = useState<string>();
  const [asTree, setAsTree] = useState(true);
  const [open, setOpen] = useState<Set<string>>(new Set());

  const scan = async (fresh: boolean) => {
    setScanning(true);
    setError(undefined);
    try {
      let c = fresh ? "0" : cursor;
      let found: KeyInfo[] = [];
      // SCAN may return few keys per page; keep going until we have a screenful or reach the end.
      do {
        const page = await client.call<ScanPage>({ op: "scan", pattern, cursor: c, kind: kind || undefined });
        found = found.concat(page.keys);
        c = page.cursor;
      } while (c !== "0" && found.length < 500);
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
  }, [client, kind]);

  const openKey = async (key: string) => {
    setValueError(undefined);
    try {
      setSelected(await client.call<KeyValue>({ op: "getKey", key }));
    } catch (e) {
      setSelected(undefined);
      setValueError(asApiError(e).message);
    }
  };

  const tree = useMemo(() => buildTree(keys), [keys]);
  const toggle = (path: string) =>
    setOpen((o) => {
      const n = new Set(o);
      if (n.has(path)) n.delete(path);
      else n.add(path);
      return n;
    });

  const renderFolder = (f: KeyFolder, depth: number): React.ReactNode[] => {
    const out: React.ReactNode[] = [];
    for (const sub of [...f.folders.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      const isOpen = open.has(sub.path);
      out.push(
        <button key={`f:${sub.path}`} className="key-item folder" style={{ paddingLeft: 8 + depth * 14 }} onClick={() => toggle(sub.path)}>
          <ChevronRight size={12} className={`chev ${isOpen ? "open" : ""}`} />
          <Folder size={12} className="tree-icon" />
          <span className="tree-name">{sub.name}</span>
          <span className="key-count">{sub.count}</span>
        </button>,
      );
      if (isOpen) out.push(...renderFolder(sub, depth + 1));
    }
    for (const k of f.keys) out.push(keyRow(k, depth, k.key.split(SEP).pop() ?? k.key));
    return out;
  };

  const keyRow = (k: KeyInfo, depth: number, label: string) => (
    <button key={`k:${k.key}`} className={`key-item ${selected?.key === k.key ? "active" : ""}`} style={{ paddingLeft: 8 + depth * 14 + (asTree ? 12 : 0) }} onClick={() => openKey(k.key)} title={k.key}>
      <span className={`type-tag t-${k.type}`}>{k.type}</span>
      <span className="tree-name">{label}</span>
      {k.ttl >= 0 && <Clock size={10} className="muted" />}
    </button>
  );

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
        <div className="key-tools">
          <select value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Filter by type">
            {TYPES.map((t) => (
              <option key={t} value={t}>
                {t || "All types"}
              </option>
            ))}
          </select>
          <div className="seg small">
            <button className={asTree ? "on" : ""} onClick={() => setAsTree(true)} title={`Group by "${SEP}"`}>
              <ListTree size={12} />
            </button>
            <button className={!asTree ? "on" : ""} onClick={() => setAsTree(false)} title="Flat list">
              <Rows3 size={12} />
            </button>
          </div>
        </div>
        <div className="key-list">
          {error && <div className="tree-msg error">{error}</div>}
          {asTree ? renderFolder(tree, 0) : keys.map((k) => keyRow(k, 0, k.key))}
          {!scanning && keys.length === 0 && !error && <div className="tree-msg muted">No keys match</div>}
          {cursor !== "0" && (
            <button className="load-more" onClick={() => scan(false)} disabled={scanning}>
              {scanning ? "Scanning…" : `Load more (${keys.length.toLocaleString()} loaded)`}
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
        {v.memory != null && (
          <span className="muted small ttl" title="MEMORY USAGE">
            <HardDrive size={12} /> {fmtBytes(v.memory)}
          </span>
        )}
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
  if (type === "stream") {
    const v = (value as { entries: [string, string[]][]; groups: Record<string, unknown>[] }) ?? { entries: [], groups: [] };
    return (
      <div className="stream">
        {v.groups.length > 0 && (
          <>
            <h4 className="section-label">Consumer groups</h4>
            <table className="grid kv">
              <thead>
                <tr>
                  <th>Group</th>
                  <th>Consumers</th>
                  <th>Pending</th>
                  <th>Last delivered</th>
                  <th>Lag</th>
                </tr>
              </thead>
              <tbody>
                {v.groups.map((g, i) => (
                  <tr key={i}>
                    <td>{String(g.name ?? "")}</td>
                    <td>{String(g.consumers ?? "")}</td>
                    <td>{String(g.pending ?? "")}</td>
                    <td className="mono">{String(g["last-delivered-id"] ?? "")}</td>
                    <td>{g.lag == null ? "—" : String(g.lag)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
        <h4 className="section-label">Latest entries</h4>
        <table className="grid kv">
          <thead>
            <tr>
              <th>ID</th>
              <th>Fields</th>
            </tr>
          </thead>
          <tbody>
            {(v.entries ?? []).map(([id, fields], i) => (
              <tr key={i}>
                <td className="mono nowrap">{id}</td>
                <td>
                  {streamFields(fields ?? []).map((f, j) => (
                    <div key={j} className="sf-row">
                      <span className="sf-key">{f.key}</span>
                      {f.json ? <JsonTree doc={f.json} /> : <span className="sf-val">{f.value}</span>}
                    </div>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  return <pre className="code-block">{JSON.stringify(value, null, 2)}</pre>;
}

function ServerInfo({ client }: { client: SessionClient }) {
  const [info, setInfo] = useState<Info>();
  const [error, setError] = useState<string>();
  const load = () =>
    client
      .call<Info>({ op: "redisInfo" })
      .then(setInfo)
      .catch((e) => setError(asApiError(e).message));
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  if (error) return <div className="status error page-inset">{error}</div>;
  if (!info)
    return (
      <div className="result-empty">
        <Loader2 size={14} className="spin" />
      </div>
    );
  const s = info.server ?? {};
  const m = info.memory ?? {};
  const st = info.stats ?? {};
  const hits = Number(st.keyspace_hits ?? 0);
  const misses = Number(st.keyspace_misses ?? 0);
  const ratio = hits + misses ? `${((hits / (hits + misses)) * 100).toFixed(1)}%` : "—";
  const uptime = Number(s.uptime_in_seconds ?? 0);
  const cards: [string, string][] = [
    ["Version", s.redis_version ?? s.valkey_version ?? "?"],
    ["Mode", `${s.redis_mode ?? "standalone"} · ${info.replication?.role ?? "?"}`],
    ["Uptime", uptime > 86400 ? `${Math.floor(uptime / 86400)} days` : `${Math.floor(uptime / 3600)} h`],
    ["Memory", `${m.used_memory_human ?? "?"} / peak ${m.used_memory_peak_human ?? "?"}`],
    ["Clients", info.clients?.connected_clients ?? "?"],
    ["Ops / sec", st.instantaneous_ops_per_sec ?? "?"],
    ["Hit ratio", ratio],
    ["Evicted keys", st.evicted_keys ?? "0"],
  ];
  const keyspace = Object.entries(info.keyspace ?? {});
  return (
    <div className="structure">
      <div className="stat-cards">
        {cards.map(([label, value]) => (
          <div key={label} className="stat-card">
            <span className="stat-label">{label}</span>
            <span className="stat-value">{value}</span>
          </div>
        ))}
      </div>
      {keyspace.length > 0 && (
        <>
          <h4>Keyspace</h4>
          <table className="grid kv structure-table">
            <thead>
              <tr>
                <th>Database</th>
                <th>Keys</th>
                <th>With expiry</th>
              </tr>
            </thead>
            <tbody>
              {keyspace.map(([db, v]) => {
                const f = Object.fromEntries(v.split(",").map((p) => p.split("=")));
                return (
                  <tr key={db}>
                    <td>{db}</td>
                    <td>{Number(f.keys ?? 0).toLocaleString()}</td>
                    <td>{Number(f.expires ?? 0).toLocaleString()}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
      <h4>All sections</h4>
      {Object.entries(info).map(([section, fields]) => (
        <details key={section} className="info-section">
          <summary>{section}</summary>
          <table className="grid kv">
            <tbody>
              {Object.entries(fields).map(([k, v]) => (
                <tr key={k}>
                  <td className="mono">{k}</td>
                  <td className="mono">{v}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      ))}
      <div className="pipeline-actions">
        <button className="btn sm" onClick={load}>
          <RefreshCw size={12} /> Refresh
        </button>
      </div>
    </div>
  );
}

function Slowlog({ client }: { client: SessionClient }) {
  const [entries, setEntries] = useState<SlowEntry[]>();
  const [error, setError] = useState<string>();
  const load = () =>
    client
      .call<SlowEntry[]>({ op: "redisSlowlog" })
      .then(setEntries)
      .catch((e) => setError(asApiError(e).message));
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  if (error) return <div className="status error page-inset">{error}</div>;
  if (!entries)
    return (
      <div className="result-empty">
        <Loader2 size={14} className="spin" />
      </div>
    );
  return (
    <div className="structure">
      <div className="pipeline-actions">
        <span className="muted small">Latest {entries.length} slow commands (threshold: slowlog-log-slower-than)</span>
        <span className="spacer" />
        <button className="btn sm" onClick={load}>
          <RefreshCw size={12} /> Refresh
        </button>
      </div>
      {entries.length === 0 ? (
        <div className="result-empty muted">No slow commands logged</div>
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

function Console({ client }: { client: SessionClient }) {
  const { confirm, dialog } = useConfirm();
  const [cmd, setCmd] = useState("");
  const [lines, setLines] = useState<ConsoleLine[]>([]);
  const [history, setHistory] = useState<string[]>([]);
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
      <button className="result-bar console-toggle" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <ChevronRight size={12} className={`chev ${open ? "open" : ""}`} />
        <span className="result-title">
          <Terminal size={12} /> Console
        </span>
        {client.readOnly && <span className="muted small">Read-only · read commands only</span>}
      </button>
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

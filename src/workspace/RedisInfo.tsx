import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronRight, ChevronsDownUp, ChevronsUpDown, Copy, Loader2, RefreshCw, Search, X } from "lucide-react";
import { asApiError } from "../api";
import { fmtBytes } from "../pg/StructureView";
import type { SessionClient } from "../session";

export type Info = Record<string, Record<string, string>>;

/** Sections whose values pack `k=v,k=v`: shown as sortable tables. */
const PACKED: Record<string, { prefix: string; label: string; sort?: string }> = {
  commandstats: { prefix: "cmdstat_", label: "Command", sort: "calls" },
  keyspace: { prefix: "", label: "Database", sort: "keys" },
  errorstats: { prefix: "errorstat_", label: "Error", sort: "count" },
  latencystats: { prefix: "latency_percentiles_usec_", label: "Command", sort: "p99" },
};

/** What the fields people look at most actually mean. */
const HELP: Record<string, string> = {
  redis_version: "Server version.",
  redis_mode: "standalone, sentinel or cluster.",
  uptime_in_seconds: "Time since the server started.",
  connected_clients: "Client connections, excluding replicas.",
  blocked_clients: "Clients waiting on a blocking command (BLPOP, XREAD…).",
  maxclients: "Connection limit; new clients are refused beyond it.",
  used_memory: "Memory allocated by Redis for data and overhead.",
  used_memory_rss: "Memory the OS reports for the process, including fragmentation.",
  used_memory_peak: "Highest used_memory since start.",
  used_memory_dataset: "Memory used by the data itself, without overhead.",
  maxmemory: "Memory limit (0 = none). At the limit the eviction policy applies.",
  maxmemory_policy: "What happens at maxmemory: evict keys (allkeys-lru, volatile-ttl…) or refuse writes (noeviction).",
  mem_fragmentation_ratio: "RSS ÷ used memory. Well above 1.5 means fragmented memory; below 1 means swapping.",
  evicted_keys: "Keys removed because maxmemory was reached.",
  expired_keys: "Keys removed because their TTL ran out.",
  keyspace_hits: "Lookups that found a key.",
  keyspace_misses: "Lookups for keys that do not exist.",
  instantaneous_ops_per_sec: "Commands per second, recently.",
  total_commands_processed: "Commands run since start.",
  rejected_connections: "Connections refused because of maxclients.",
  role: "master or replica.",
  connected_slaves: "Replicas attached to this server.",
  master_link_status: "On a replica: up when replication is working.",
  master_repl_offset: "Replication stream position; compare with replicas to see lag.",
  rdb_last_save_time: "When the last RDB snapshot finished.",
  rdb_changes_since_last_save: "Writes not yet in a snapshot.",
  rdb_last_bgsave_status: "Result of the last background save.",
  aof_enabled: "Whether the append-only file is on.",
  aof_last_write_status: "Result of the last AOF write.",
  used_cpu_sys: "CPU seconds spent in the kernel.",
  used_cpu_user: "CPU seconds spent in Redis itself.",
  latest_fork_usec: "Duration of the last fork (snapshot or rewrite); long forks pause the server.",
  total_net_input_bytes: "Bytes received since start.",
  total_net_output_bytes: "Bytes sent since start.",
  pubsub_channels: "Channels with subscribers.",
  lazyfree_pending_objects: "Objects waiting to be freed in the background.",
};

const num = (v: string) => (v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);

function duration(secs: number) {
  if (secs < 60) return `${secs.toFixed(secs < 10 && secs % 1 ? 1 : 0)} s`;
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min ${Math.floor(secs % 60)} s`;
}
const micros = (us: number) => (us < 1000 ? `${us.toFixed(us < 10 ? 2 : 1)} µs` : us < 1e6 ? `${(us / 1000).toFixed(1)} ms` : `${(us / 1e6).toFixed(2)} s`);

/** A human reading of a raw value, when one helps. */
export function humanize(key: string, value: string, siblings: Record<string, string>): string | undefined {
  const n = num(value);
  if (n === undefined) return undefined;
  if (key.endsWith("_human") || `${key}_human` in siblings) return undefined;
  if (/_in_seconds$|_sec$|^uptime$/.test(key)) return duration(n);
  if (/_usec$/.test(key)) return micros(n);
  if (/_ms$|_msec$/.test(key)) return duration(n / 1000);
  // Unix timestamps (seconds), e.g. rdb_last_save_time.
  if (/_time$|_timestamp$/.test(key) && n > 1e9 && n < 1e10) return new Date(n * 1000).toLocaleString();
  if (/bytes|memory|_size$|_rss$|_buffer/.test(key) && n >= 1024) return fmtBytes(n);
  return undefined;
}

/** `calls=4,usec=1102` → { calls: "4", usec: "1102" }. */
export function unpack(v: string): Record<string, string> {
  return Object.fromEntries(v.split(",").map((p) => p.split("=") as [string, string]).filter((p) => p.length === 2));
}

function highlight(text: string, q: string): ReactNode {
  if (!q) return text;
  const i = text.toLowerCase().indexOf(q);
  if (i < 0) return text;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + q.length)}</mark>
      {text.slice(i + q.length)}
    </>
  );
}

export function RedisInfo({ client }: { client: SessionClient }) {
  const [info, setInfo] = useState<Info>();
  const [prev, setPrev] = useState<Info>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [at, setAt] = useState<Date>();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<Set<string>>(new Set(["server", "memory", "stats"]));
  const [copied, setCopied] = useState<string>();
  const refs = useRef<Record<string, HTMLElement | null>>({});
  const current = useRef<Info>(undefined);

  const load = useCallback(() => {
    setLoading(true);
    client
      .call<Info>({ op: "redisInfo", all: true })
      .then((next) => {
        setPrev(current.current);
        current.current = next;
        setInfo(next);
        setAt(new Date());
        setError(undefined);
      })
      .catch((e) => setError(asApiError(e).message))
      .finally(() => setLoading(false));
  }, [client]);
  useEffect(load, [load]);

  const q = query.trim().toLowerCase();
  const sections = useMemo(() => {
    if (!info) return [];
    return Object.entries(info)
      .map(([name, fields]) => {
        const all = Object.entries(fields);
        const rows = !q || name.includes(q) ? all : all.filter(([k, v]) => k.toLowerCase().includes(q) || v.toLowerCase().includes(q));
        return { name, fields, rows, total: all.length };
      })
      .filter((s) => s.rows.length > 0);
  }, [info, q]);

  const copy = (label: string, text: string) => {
    navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(label);
        setTimeout(() => setCopied((c) => (c === label ? undefined : c)), 1200);
      },
      () => {},
    );
  };
  const copyAll = () => info && copy("all", Object.entries(info).map(([s, f]) => `# ${s}\n${Object.entries(f).map(([k, v]) => `${k}:${v}`).join("\n")}`).join("\n\n"));

  const jump = (name: string) => {
    setOpen((o) => new Set(o).add(name));
    requestAnimationFrame(() => refs.current[name]?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };

  if (error && !info) return <div className="status error page-inset">{error}</div>;
  if (!info)
    return (
      <div className="result-empty">
        <Loader2 size={14} className="spin" />
      </div>
    );

  const allOpen = sections.every((s) => open.has(s.name));
  return (
    <div className="redis-info">
      <div className="info-bar">
        <div className="info-search">
          <Search size={12} />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search fields and values" spellCheck={false} />
          {query && (
            <button className="icon-btn sm" onClick={() => setQuery("")} aria-label="Clear search">
              <X size={11} />
            </button>
          )}
        </div>
        <button className="btn sm ghost" onClick={() => setOpen(allOpen ? new Set() : new Set(sections.map((s) => s.name)))} disabled={!!q}>
          {allOpen ? <ChevronsDownUp size={12} /> : <ChevronsUpDown size={12} />} {allOpen ? "Collapse all" : "Expand all"}
        </button>
        <span className="muted small info-updated">
          {error ? <span className="error-text">{error}</span> : at && `Updated ${at.toLocaleTimeString()}${prev ? " · changes since the previous refresh are highlighted" : ""}`}
        </span>
        <button className="btn sm ghost" onClick={copyAll}>
          <Copy size={12} /> {copied === "all" ? "Copied" : "Copy all"}
        </button>
        <button className="btn sm" onClick={load} disabled={loading}>
          <RefreshCw size={12} className={loading ? "spin" : undefined} /> Refresh
        </button>
      </div>

      <div className="info-chips">
        {sections.map((s) => (
          <button key={s.name} className="info-chip" onClick={() => jump(s.name)}>
            {s.name}
            <span>{q ? `${s.rows.length}/${s.total}` : s.total}</span>
          </button>
        ))}
        {sections.length === 0 && <span className="muted small">Nothing matches “{query}”.</span>}
      </div>

      <div className="info-grid">
        {sections.map((s) => (
          // A plain button, not <details>: WebKit does not reliably toggle a
          // React-controlled <details> whose <summary> is a flex container.
          <section
            key={s.name}
            ref={(el) => {
              refs.current[s.name] = el;
            }}
            className={`info-card ${PACKED[s.name] ? "wide" : ""} ${!!q || open.has(s.name) ? "open" : ""}`}
          >
            <button
              className="info-card-head"
              aria-expanded={!!q || open.has(s.name)}
              disabled={!!q}
              onClick={() =>
                setOpen((o) => {
                  const n = new Set(o);
                  if (n.has(s.name)) n.delete(s.name);
                  else n.add(s.name);
                  return n;
                })
              }
            >
              <ChevronRight size={13} className="info-caret" />
              {s.name}
              <span className="muted small">{s.rows.length} fields</span>
            </button>
            {(!!q || open.has(s.name)) && (PACKED[s.name] ? (
              <PackedTable spec={PACKED[s.name]} rows={s.rows} q={q} />
            ) : (
              <table className="info-table">
                <tbody>
                  {s.rows.map(([k, v]) => {
                    const before = prev?.[s.name]?.[k];
                    const delta = before !== undefined && before !== v && num(v) !== undefined && num(before) !== undefined ? num(v)! - num(before)! : undefined;
                    const changed = before !== undefined && before !== v;
                    const human = humanize(k, v, s.fields);
                    return (
                      <tr key={k} className={changed ? "changed" : undefined}>
                        <td className="info-key" title={HELP[k]}>
                          {highlight(k, q)}
                          {HELP[k] && <span className="info-help">?</span>}
                        </td>
                        <td className="info-val" onClick={() => copy(`${s.name}.${k}`, v)} title="Click to copy">
                          <span className="mono">{highlight(v, q)}</span>
                          {human && <span className="info-human">{human}</span>}
                          {delta !== undefined && delta !== 0 && (
                            <span className={`info-delta ${delta > 0 ? "up" : "down"}`}>
                              {delta > 0 ? "+" : ""}
                              {Number.isInteger(delta) ? delta.toLocaleString() : delta.toFixed(2)}
                            </span>
                          )}
                          {copied === `${s.name}.${k}` && <span className="info-copied">Copied</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}

function PackedTable({ spec, rows, q }: { spec: (typeof PACKED)[string]; rows: [string, string][]; q: string }) {
  const parsed = useMemo(() => rows.map(([k, v]) => ({ name: k.startsWith(spec.prefix) ? k.slice(spec.prefix.length) : k, f: unpack(v) })), [rows, spec]);
  const columns = useMemo(() => {
    const seen: string[] = [];
    for (const r of parsed) for (const c of Object.keys(r.f)) if (!seen.includes(c)) seen.push(c);
    return seen;
  }, [parsed]);
  const [sort, setSort] = useState<{ col: string; desc: boolean }>({ col: spec.sort && columns.includes(spec.sort) ? spec.sort : (columns[0] ?? ""), desc: true });
  const sorted = useMemo(() => {
    const val = (r: (typeof parsed)[number]) => (sort.col === "" ? r.name : (num(r.f[sort.col] ?? "") ?? r.f[sort.col] ?? ""));
    return [...parsed].sort((a, b) => {
      const [x, y] = [val(a), val(b)];
      const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
      return sort.desc ? -c : c;
    });
  }, [parsed, sort]);
  const max = useMemo(() => Math.max(1, ...parsed.map((r) => num(r.f[spec.sort ?? ""] ?? "") ?? 0)), [parsed, spec]);
  const header = (col: string, label: string) => (
    <th key={col} onClick={() => setSort((s) => ({ col, desc: s.col === col ? !s.desc : true }))} className="sortable">
      {label}
      {sort.col === col && (sort.desc ? <ArrowDown size={10} /> : <ArrowUp size={10} />)}
    </th>
  );
  const show = (c: string, v: string | undefined) => {
    const n = num(v ?? "");
    if (n === undefined) return v ?? "";
    if (/usec|^p\d/.test(c)) return micros(n);
    return n.toLocaleString();
  };
  return (
    <table className="info-table packed">
      <thead>
        <tr>
          {header("", spec.label)}
          {columns.map((c) => header(c, c.replace(/_/g, " ")))}
        </tr>
      </thead>
      <tbody>
        {sorted.map((r) => (
          <tr key={r.name}>
            <td className="mono">{highlight(r.name, q)}</td>
            {columns.map((c) => (
              <td key={c} className="num">
                {/* The main column carries a bar, so the heavy hitters stand out. */}
                {c === spec.sort && (
                  <span className="inline-bar-track info-bar-cell">
                    <span style={{ width: `${((num(r.f[c] ?? "") ?? 0) / max) * 100}%` }} />
                  </span>
                )}
                {show(c, r.f[c])}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

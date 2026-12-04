import { useVirtualizer } from "@tanstack/react-virtual";
import { ErrorState, WriteLock, Loading } from "../ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Clock, Eye, Folder, HardDrive, ListTree, Loader2, Plus, Radio, RefreshCw, Rows3, Search, Terminal, Trash2 } from "lucide-react";
import { asApiError } from "../api";
import { queryWithConfirm, useConfirm } from "../useConfirm";
import { JsonTree } from "../mongo/JsonTree";
import { OverviewDoc } from "../pg/OverviewDoc";
import type { SessionClient } from "../session";
import { useDraft } from "../useDraft";
import { useTabbarSlot } from "../tabbarSlot";
import { createPortal } from "react-dom";
import { Splitter } from "../Splitter";
import { PANES, usePaneWidth } from "../pane";
import { RedisInfo } from "./RedisInfo";
import { slowThreshold } from "./redisFormat";
import { SEP, buildTree, type KeyFolder, type KeyInfo } from "./redisTree";
import { streamFields } from "./streamFields";
import { Visible } from "../Visible";
import { ENGINES } from "../types";
import { clockTime } from "../live";
import { LiveBadge, PubSub } from "./RedisLive";
import { useKeyWatch, useSelectedKey, useStreamTail } from "./redisLiveHooks";
import { CollectionEdit, KeyActions, NewKey, StreamAdd, StringEdit } from "./RedisEdit";
import { CopyButton } from "../CopyButton";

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
  /** Cursor of the next page of a hash, list, set, sorted set or stream; null at the end. */
  next?: string | null;
}
interface ConsoleLine {
  cmd: string;
  out?: unknown;
  error?: string;
}
interface SlowEntry {
  id: number;
  at: number;
  micros: number;
  command: string;
  client: string | null;
}

const KEY_ROW_H = 26;
const TYPES = ["", "string", "hash", "list", "set", "zset", "stream"];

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

type Mode = "keys" | "overview" | "info" | "slowlog" | "pubsub";

export function RedisWorkspace({ client, header, active = true }: { client: SessionClient; header?: React.ReactNode; active?: boolean }) {
  const [mode, setMode] = useState<Mode>("keys");
  const live = !!ENGINES[client.engine].live;
  // Pub/Sub stays mounted once opened, so a subscription keeps running while you look at INFO.
  const [pubsubOpened, setPubsubOpened] = useState(false);
  const [pubsubLive, setPubsubLive] = useState(false);
  const slot = useTabbarSlot();
  const views: [Mode, string][] = [
    ["keys", "Keys"],
    ["overview", "Overview"],
    ["info", "INFO"],
    ["slowlog", "Slow log"],
    ...(live ? ([["pubsub", "Pub/Sub"]] as [Mode, string][]) : []),
  ];
  const modes = (
    <div className="seg small" role="tablist" aria-label="Redis view">
      {views.map(([m, label]) => (
        <button
          key={m}
          role="tab"
          aria-selected={mode === m}
          className={mode === m ? "on" : ""}
          onClick={() => {
            setMode(m);
            if (m === "pubsub") setPubsubOpened(true);
          }}
        >
          {label}
          {m === "pubsub" && pubsubLive && <span className="live-dot" title="Subscribed" aria-label="subscribed" />}
        </button>
      ))}
    </div>
  );
  return (
    <div className="redis-ws">
      {/* One tab row: the view switch sits in the connection's tab bar when there is one. */}
      {slot ? createPortal(modes, slot) : <div className="doc-toolbar">{modes}</div>}
      {mode === "keys" && <Keys client={client} header={header} active={active} />}
      {mode === "overview" && <OverviewDoc client={client} />}
      {mode === "info" && <RedisInfo client={client} />}
      {mode === "slowlog" && <Slowlog client={client} />}
      {live && pubsubOpened && (
        <div className="pubsub-host" hidden={mode !== "pubsub"}>
          <PubSub client={client} active={active} onLive={setPubsubLive} />
        </div>
      )}
    </div>
  );
}

function Keys({ client, header, active }: { client: SessionClient; header?: React.ReactNode; active: boolean }) {
  const [pattern, setPattern] = useState("*");
  const [kind, setKind] = useState("");
  const pane = usePaneWidth(PANES.sidebar);
  const [keys, setKeys] = useState<KeyInfo[]>([]);
  const [cursor, setCursor] = useState<string>("0");
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string>();
  const { selected, valueError, openKey, refreshKey, clearKey } = useSelectedKey<KeyValue>(client);
  const writable = !client.readOnly;
  const [newKey, setNewKey] = useState(false);
  const [asTree, setAsTree] = useState(true);
  const [open, setOpen] = useState<Set<string>>(new Set());

  /** Pattern and type the current cursor belongs to: "Load more" continues that
   * scan even if the pattern box was edited since. */
  const scanned = useRef({ pattern, kind });
  /** Only the latest scan may update the list; older replies are dropped. */
  const scanId = useRef(0);

  const scan = async (fresh: boolean) => {
    const id = ++scanId.current;
    if (fresh) scanned.current = { pattern, kind };
    const { pattern: p, kind: k } = scanned.current;
    setScanning(true);
    setError(undefined);
    try {
      let c = fresh ? "0" : cursor;
      let found: KeyInfo[] = [];
      // SCAN may return few keys per page; keep going until we have a screenful or reach the end.
      do {
        const page = await client.call<ScanPage>({ op: "scan", pattern: p, cursor: c, kind: k || undefined });
        if (id !== scanId.current) return;
        found = found.concat(page.keys);
        c = page.cursor;
      } while (c !== "0" && found.length < 500);
      setKeys((prev) => (fresh ? found : prev.concat(found)));
      setCursor(c);
    } catch (e) {
      if (id === scanId.current) setError(asApiError(e).message);
    } finally {
      if (id === scanId.current) setScanning(false);
    }
  };

  useEffect(() => {
    scan(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, kind]);

  const tree = useMemo(() => buildTree(keys), [keys]);
  const toggle = (path: string) =>
    setOpen((o) => {
      const n = new Set(o);
      if (n.has(path)) n.delete(path);
      else n.add(path);
      return n;
    });

  // Flattened rows, so only the ones on screen are drawn (a scan can return many thousands).
  type Row = { folder: KeyFolder; depth: number } | { key: KeyInfo; depth: number; label: string };
  const flatten = (f: KeyFolder, depth: number, out: Row[]): Row[] => {
    for (const sub of [...f.folders.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      out.push({ folder: sub, depth });
      if (open.has(sub.path)) flatten(sub, depth + 1, out);
    }
    for (const k of f.keys) out.push({ key: k, depth, label: k.key.split(SEP).pop() ?? k.key });
    return out;
  };
  const rows: Row[] = asTree ? flatten(tree, 0, []) : keys.map((k) => ({ key: k, depth: 0, label: k.key }));
  const listRef = useRef<HTMLDivElement>(null);
  const virt = useVirtualizer({ count: rows.length, getScrollElement: () => listRef.current, estimateSize: () => KEY_ROW_H, overscan: 16 });
  const folderRow = (sub: KeyFolder, depth: number) => {
    const isOpen = open.has(sub.path);
    return (
      <button className="key-item folder" style={{ paddingLeft: 8 + depth * 14 }} onClick={() => toggle(sub.path)} aria-expanded={isOpen}>
        <ChevronRight size={12} className={`chev ${isOpen ? "open" : ""}`} />
        <Folder size={12} className="tree-icon" />
        <span className="tree-name">{sub.name}</span>
        <span className="key-count">{sub.count}</span>
      </button>
    );
  };

  const keyRow = (k: KeyInfo, depth: number, label: string) => (
    <button className={`key-item ${selected?.key === k.key ? "active" : ""}`} style={{ paddingLeft: 8 + depth * 14 + (asTree ? 12 : 0) }} onClick={() => openKey(k.key)} title={k.key}>
      <span className={`type-tag t-${k.type}`}>{k.type}</span>
      <span className="tree-name">{label}</span>
      {k.ttl >= 0 && <Clock size={10} className="muted" />}
    </button>
  );

  return (
    <div className="ws" style={pane.columns}>
      <Splitter state={pane} label="Resize sidebar" />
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
          <input value={pattern} onChange={(e) => setPattern(e.target.value)} aria-label="Key pattern" placeholder="Pattern, e.g. user:*" spellCheck={false} />
          <button type="submit" className="icon-btn sm" title="Scan" aria-label="Scan" disabled={scanning}>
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
          {writable && (
            <button className="icon-btn sm" onClick={() => setNewKey(true)} aria-label="New key" title="New key">
              <Plus size={13} />
            </button>
          )}
          <div className="seg small">
            <button className={asTree ? "on" : ""} onClick={() => setAsTree(true)} title={`Group by "${SEP}"`} aria-label="Group keys as a tree" aria-pressed={asTree}>
              <ListTree size={12} />
            </button>
            <button className={!asTree ? "on" : ""} onClick={() => setAsTree(false)} title="Flat list" aria-label="Flat key list" aria-pressed={!asTree}>
              <Rows3 size={12} />
            </button>
          </div>
        </div>
        <div className="key-list" ref={listRef}>
          {error && <div className="tree-msg error">{error}</div>}
          <div className="key-rows" style={{ height: virt.getTotalSize() }}>
            {virt.getVirtualItems().map((v) => {
              const r = rows[v.index];
              return (
                <div key={"folder" in r ? `f:${r.folder.path}` : `k:${r.key.key}`} className="key-row" style={{ transform: `translateY(${v.start}px)` }}>
                  {"folder" in r ? folderRow(r.folder, r.depth) : keyRow(r.key, r.depth, r.label)}
                </div>
              );
            })}
          </div>
          {scanning && keys.length === 0 && !error && <div className="tree-msg muted">Scanning…</div>}
          {!scanning && keys.length === 0 && !error && (
            <div className="tree-msg muted">{scanned.current.pattern === "*" && !scanned.current.kind ? "No keys" : "No keys match"}</div>
          )}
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
          {selected ? (
            <ValueView
              key={selected.key}
              v={selected}
              client={client}
              active={active}
              refresh={() => refreshKey(selected.key)}
              writable={writable}
              onRenamed={(to) => {
                setKeys((ks) => ks.map((k) => (k.key === selected.key ? { ...k, key: to } : k)));
                openKey(to);
              }}
              onDeleted={() => {
                setKeys((ks) => ks.filter((k) => k.key !== selected.key));
                clearKey();
              }}
            />
          ) : (
            !valueError && <div className="result-empty muted">Select a key</div>
          )}
        </div>
        <Console client={client} />
      </section>
      {newKey && (
        <NewKey
          client={client}
          onClose={() => setNewKey(false)}
          onCreated={(key) => {
            scan(true);
            openKey(key);
          }}
        />
      )}
    </div>
  );
}

function ValueView({
  v,
  client,
  active,
  refresh,
  writable = false,
  onRenamed,
  onDeleted,
}: {
  v: KeyValue;
  client: SessionClient;
  active: boolean;
  refresh: () => void;
  writable?: boolean;
  onRenamed?: (to: string) => void;
  onDeleted?: () => void;
}) {
  const canLive = !!ENGINES[client.engine].live;
  const isStream = v.type === "stream";
  const [on, setOn] = useState(false);
  const { confirm, dialog } = useConfirm();
  const [entryErr, setEntryErr] = useState<string>();
  const deleteEntry = async (id: string) => {
    if (!(await confirm({ title: "Delete entry", message: `Delete stream entry ${id} from ${v.key}? It can't be undone.`, action: "Delete entry" }))) return;
    setEntryErr(undefined);
    try {
      await client.call({ op: "redisEdit", key: v.key, action: "streamDel", id });
      refresh();
    } catch (e) {
      setEntryErr(asApiError(e).message);
    }
  };
  // Further pages, appended below the first. A refresh (edit, watch) shows the first page again.
  const [more, setMore] = useState<{ items: unknown[]; next?: string | null; loading?: boolean; error?: string }>({ items: [], next: v.next });
  useEffect(() => setMore({ items: [], next: v.next }), [v]);
  const loadMore = async () => {
    if (!more.next) return;
    setMore((m) => ({ ...m, loading: true, error: undefined }));
    try {
      const r = await client.call<{ items: unknown[]; next: string | null }>({ op: "keyPage", key: v.key, kind: v.type, cursor: more.next });
      setMore((m) => ({ items: [...m.items, ...r.items], next: r.next }));
    } catch (e) {
      setMore((m) => ({ ...m, loading: false, error: asApiError(e).message }));
    }
  };
  const paged = useMemo(() => {
    if (!more.items.length) return v.value;
    if (isStream) {
      const base = v.value as { entries: StreamEntryRow[]; groups: unknown[] };
      return { ...base, entries: [...(base?.entries ?? []), ...(more.items as StreamEntryRow[])] };
    }
    return [...((v.value as unknown[]) ?? []), ...more.items];
  }, [v.value, more.items, isStream]);
  const shownCount = isStream ? ((paged as { entries?: unknown[] })?.entries?.length ?? 0) : Array.isArray(paged) ? paged.length : 0;

  const newestShown = isStream ? (v.value as { entries?: StreamEntryRow[] } | undefined)?.entries?.[0]?.[0] : undefined;
  const tail = useStreamTail(client, v.key, canLive && on && isStream, active, newestShown);
  const watch = useKeyWatch(client, v.key, canLive && on && !isStream, active, refresh);
  const state = isStream ? tail.state : watch.state;
  const value = useMemo(() => {
    if (!isStream || !tail.entries.length) return paged;
    const base = (paged as { entries: StreamEntryRow[]; groups: unknown[] }) ?? { entries: [], groups: [] };
    const seen = new Set(tail.entries.map(([id]) => id));
    return { ...base, entries: [...tail.entries, ...(base.entries ?? []).filter(([id]) => !seen.has(id))] };
  }, [isStream, tail.entries, paged]);
  return (
    <div className="value">
      {dialog}
      <header className="value-head">
        <div className="vh-row">
          <span className={`type-tag t-${v.type}`}>{v.type}</span>
          <h3 className="mono" title={v.key}>
            {v.key}
          </h3>
          <CopyButton text={v.key} title="Copy key name" size={12} />
          <span className="spacer" />
          {writable && (
            <div className="vh-actions">
              <KeyActions client={client} keyName={v.key} ttl={v.ttl} onChanged={refresh} onRenamed={(to) => onRenamed?.(to)} onDeleted={() => onDeleted?.()} />
            </div>
          )}
        </div>
        <div className="vh-meta">
          {v.size != null && (
            <span className="chip">
              <Rows3 size={11} /> {v.type === "string" ? fmtBytes(Number(v.size)) : `${Number(v.size).toLocaleString()} ${v.type === "hash" ? "fields" : v.type === "stream" ? "entries" : "items"}`}
            </span>
          )}
          {v.memory != null && (
            <span className="chip" title="Memory used (MEMORY USAGE)">
              <HardDrive size={11} /> {fmtBytes(v.memory)}
            </span>
          )}
          <span className={`chip${v.ttl >= 0 ? " warn" : ""}`} title="Time to live">
            <Clock size={11} /> {v.ttl >= 0 ? `expires in ${fmtTtl(v.ttl)}` : "no expiry"}
          </span>
          <span className="spacer" />
          {on && <LiveNote isStream={isStream} lastAt={isStream ? tail.lastAt : watch.events[0]?.at} count={isStream ? tail.received : watch.events.length} newestId={isStream ? newestId(value) : undefined} />}
          {canLive && (
            <>
              <LiveBadge state={state} />
              <button
                className={`btn ghost sm ${on ? "on" : ""}`}
                aria-pressed={on}
                onClick={() => setOn((x) => !x)}
                title={
                  isStream
                    ? "Show new entries as they are added (XREAD BLOCK on its own connection)"
                    : "Refresh when this key changes: keyspace events if the server sends them, otherwise polling every 2 s. Polling compares type, size, TTL and the part of the value shown here (first 256 KB or first page of items), so an in-place change further in that keeps the size the same is not noticed."
                }
              >
                {isStream ? <Radio size={12} /> : <Eye size={12} />} {isStream ? "Live tail" : "Watch"}
              </button>
            </>
          )}
        </div>
      </header>
      {!isStream && on && watch.events.length > 0 && (
        <div className="watch-log muted small" aria-label="Recent changes">
          {watch.events.slice(0, 6).map((e, i) => (
            <span key={`${e.at}:${i}`}>
              <span className="mono">{clockTime(e.at)}</span> {e.event}
            </span>
          ))}
        </div>
      )}
      <div className="value-body padded">
        {writable && v.type === "string" ? (
          <StringEdit client={client} keyName={v.key} value={String(v.value ?? "")} size={typeof v.size === "number" ? v.size : null} onChanged={refresh}>
            <Value type={v.type} value={value} fresh={tail.fresh} />
          </StringEdit>
        ) : writable && ["hash", "zset", "list", "set"].includes(v.type) ? (
          <CollectionEdit client={client} keyName={v.key} type={v.type} value={paged} onChanged={refresh} />
        ) : (
          <>
            {writable && isStream && <StreamAdd client={client} keyName={v.key} onChanged={refresh} />}
            {entryErr && <div className="status error page-inset">{entryErr}</div>}
            <Value type={v.type} value={value} fresh={tail.fresh} onDeleteEntry={writable && isStream ? deleteEntry : undefined} />
          </>
        )}
        {(more.next || more.items.length > 0) && (
          <div className="load-more">
            <span className="muted small">
              Showing {shownCount.toLocaleString()}
              {v.size != null && ` of ${Number(v.size).toLocaleString()}`}
            </span>
            {more.next && (
              <button className="btn sm" onClick={loadMore} disabled={more.loading}>
                {more.loading ? <Loader2 size={12} className="spin" /> : null} Load more
              </button>
            )}
            {more.error && <span className="rx-err">{more.error}</span>}
          </div>
        )}
      </div>
    </div>
  );
}

type StreamEntryRow = [string, string[]];

/** Newest entry id shown (stream ids start with the ms timestamp they were added at). */
function newestId(value: unknown): string | undefined {
  return (value as { entries?: StreamEntryRow[] } | undefined)?.entries?.[0]?.[0];
}

const ago = (ms: number) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s ago`;
  return `${Math.floor(s / 3600)}h ago`;
};

/** While a live view is on: when the last update arrived and how many since it started. */
export function LiveNote({ isStream, lastAt, count, newestId: id }: { isStream: boolean; lastAt?: number; count: number; newestId?: string }) {
  // For streams, the newest entry's own timestamp says when it was written, even before the tail received anything.
  const written = id ? Number(id.split("-")[0]) : undefined;
  const at = lastAt ?? (written && Number.isFinite(written) ? written : undefined);
  // Ticks only this note's "… ago", not the whole value view.
  const [, setNow] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return (
    <span className="chip live-note" title={at ? new Date(at).toLocaleString() : undefined}>
      {at ? (
        <>
          {isStream ? "Last entry" : "Last change"} {clockTime(at)} · {ago(at)}
        </>
      ) : (
        <>Waiting for {isStream ? "new entries" : "changes"}…</>
      )}
      {count > 0 && <b> · {count.toLocaleString()} new</b>}
    </span>
  );
}

function Value({ type, value, fresh, onDeleteEntry }: { type: string; value: unknown; fresh?: Set<string>; onDeleteEntry?: (id: string) => void }) {
  if (type === "string") {
    const s = String(value ?? "");
    let pretty = s;
    try {
      pretty = JSON.stringify(JSON.parse(s), null, 2);
    } catch {
      /* not JSON */
    }
    return <pre className="code-block card">{pretty}</pre>;
  }
  if (type === "hash" || type === "zset") {
    const pairs = (value as [string, string][]) ?? [];
    return (
      <div className="kv-card"><table className="grid kv">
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
      </table></div>
    );
  }
  if (type === "list" || type === "set") {
    const items = (value as string[]) ?? [];
    return (
      <div className="kv-card"><table className="grid kv">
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
      </table></div>
    );
  }
  if (type === "stream") {
    const v = (value as { entries: [string, string[]][]; groups: Record<string, unknown>[] }) ?? { entries: [], groups: [] };
    return (
      <div className="stream">
        {v.groups.length > 0 && (
          <>
            <h4 className="section-label">Consumer groups</h4>
            <div className="kv-card"><table className="grid kv">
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
            </table></div>
          </>
        )}
        <h4 className="section-label">Latest entries</h4>
        <div className="kv-card"><table className="grid kv">
          <thead>
            <tr>
              <th>ID</th>
              <th>Fields</th>
            </tr>
          </thead>
          <tbody>
            {(v.entries ?? []).map(([id, fields], i) => (
              <tr key={id ?? i} className={fresh?.has(id) ? "live-new" : undefined}>
                <td className="mono nowrap">
                  {id}
                  <CopyButton
                    text={() => JSON.stringify({ id, fields: Object.fromEntries(streamFields(fields ?? []).map((f) => [f.key, f.json ?? f.value])) }, null, 2)}
                    title={`Copy entry ${id}`}
                    className="icon-btn sm rx-copy"
                    size={11}
                  />
                  {onDeleteEntry && (
                    <button className="icon-btn sm rx-copy rx-del" aria-label={`Delete entry ${id}`} title="Delete this entry" onClick={() => onDeleteEntry(id)}>
                      <Trash2 size={11} />
                    </button>
                  )}
                </td>
                <td>
                  {streamFields(fields ?? []).map((f, j) => (
                    <div key={j} className="sf-row">
                      <span className="sf-key">{f.key}</span>
                      {f.json ? <JsonTree doc={f.json} /> : <span className="sf-val"><Visible text={f.value} /></span>}
                    </div>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
      </div>
    );
  }
  return <pre className="code-block">{JSON.stringify(value, null, 2)}</pre>;
}

interface SlowConfig {
  slowerThanMicros: number | null;
  maxLen: number | null;
}

function Slowlog({ client }: { client: SessionClient }) {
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

function Console({ client }: { client: SessionClient }) {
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

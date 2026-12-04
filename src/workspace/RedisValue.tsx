import { useEffect, useMemo, useState } from "react";
import { Clock, Eye, HardDrive, Loader2, Radio, Rows3, Trash2 } from "lucide-react";
import { asApiError } from "../api";
import { useConfirm } from "../useConfirm";
import { JsonTree } from "../mongo/JsonTree";
import type { SessionClient } from "../session";
import { streamFields } from "./streamFields";
import { Visible } from "../Visible";
import { ENGINES } from "../types";
import { clockTime } from "../live";
import { LiveBadge } from "./RedisLive";
import { useKeyWatch, useStreamTail } from "./redisLiveHooks";
import { CollectionEdit, KeyActions, StreamAdd, StringEdit } from "./RedisEdit";
import { CopyButton } from "../CopyButton";

export interface KeyValue {
  key: string;
  type: string;
  ttl: number;
  size: number | null;
  memory: number | null;
  value: unknown;
  /** Cursor of the next page of a hash, list, set, sorted set or stream; null at the end. */
  next?: string | null;
}

export const fmtTtl = (ms: number) => {
  if (ms < 0) return "no expiry";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
};

export const fmtBytes = (n: number) => {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
};

export function ValueView({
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

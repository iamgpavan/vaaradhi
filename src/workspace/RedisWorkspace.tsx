import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Clock, Folder, ListTree, Loader2, Plus, RefreshCw, Rows3, Search } from "lucide-react";
import { asApiError } from "../api";
import { OverviewDoc } from "../pg/OverviewDoc";
import type { SessionClient } from "../session";
import { useTabbarSlot } from "../tabbarSlot";
import { createPortal } from "react-dom";
import { Splitter } from "../Splitter";
import { PANES, usePaneWidth } from "../pane";
import { RedisInfo } from "./RedisInfo";
import { SEP, buildTree, type KeyFolder, type KeyInfo } from "./redisTree";
import { ENGINES } from "../types";
import { PubSub } from "./RedisLive";
import { useSelectedKey } from "./redisLiveHooks";
import { NewKey } from "./RedisEdit";
import { ValueView, type KeyValue } from "./RedisValue";
import { Console, Slowlog } from "./RedisTools";

interface ScanPage {
  cursor: string;
  keys: KeyInfo[];
}




const KEY_ROW_H = 26;
const TYPES = ["", "string", "hash", "list", "set", "zset", "stream"];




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

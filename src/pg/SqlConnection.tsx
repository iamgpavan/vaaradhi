import { uid } from "../id";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Code2, Gauge, Network, Pin, PinOff, Play, Plus, RefreshCw, Search, SquareTerminal, Table2, X } from "lucide-react";
import { api, asApiError, type SessionInfo, type TreeNode } from "../api";
import { ContextMenu, type MenuItem } from "../ContextMenu";
import { ErrorBoundary } from "../ErrorBoundary";
import type { SessionClient } from "../session";
import { Splitter } from "../Splitter";
import { PANES, usePaneWidth } from "../pane";
import { ENGINES } from "../types";
import { pathId, Tree } from "../Tree";
import { useConfirm } from "../useConfirm";
import type { Parking } from "../warm";
import { DatabasePicker, type DbEntry } from "../workspace/DatabasePicker";
import { autoColor, loadColors, resolveColor, saveColor, tableColorKey, type ColorChoice, type TabColor } from "../tabColors";
import { TabColorMenu } from "../TabColorMenu";
import { OverviewDoc } from "./OverviewDoc";
import { QueryDoc } from "./QueryDoc";
import { QuickOpen } from "./QuickOpen";
import { selectStar } from "./sql";
import { TableDoc, type TableState } from "./TableDoc";

// The diagram pulls in React Flow and the ELK layout engine; load them on first use.
const DiagramDoc = lazy(() => import("./diagram/DiagramDoc"));

type Doc = (
  | { id: string; db: string; kind: "query"; title: string; sql: string }
  | { id: string; db: string; kind: "table"; schema: string; table: string; view?: TableState }
  | { id: string; db: string; kind: "overview" }
  | { id: string; db: string; kind: "diagram" }
) & {
  /** Hand-picked color for a non-table tab (memory only; table colors are saved per table). */
  color?: ColorChoice;
};

type Remembered = { db: string; kind: "query" } | { db: string; kind: "table"; schema: string; table: string };

const DOCS_KEY = "vaaradhi.docs.v1";
const EXPANDED_KEY = "vaaradhi.expanded.v1";
const MAX_DOCS = 20;

function loadDocs(pid: string): Remembered[] {
  try {
    return JSON.parse(localStorage.getItem(DOCS_KEY) ?? "{}")[pid] ?? [];
  } catch {
    return [];
  }
}
function saveDocs(pid: string, docs: Doc[]) {
  try {
    const all = JSON.parse(localStorage.getItem(DOCS_KEY) ?? "{}");
    // Query text is never persisted: it can contain sensitive literals. The
    // overview tab is not remembered: it opens with every connection anyway.
    all[pid] = docs.filter((d) => d.kind === "table" || d.kind === "query").map((d) => (d.kind === "table" ? { db: d.db, kind: d.kind, schema: d.schema, table: d.table } : { db: d.db, kind: d.kind }));
    localStorage.setItem(DOCS_KEY, JSON.stringify(all));
  } catch {
    /* best-effort */
  }
}

/** Databases expanded in the sidebar, per connection (names only). */
function loadExpanded(pid: string): string[] | undefined {
  try {
    const v = JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? "{}")[pid];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !x.includes("\u0000")) : undefined;
  } catch {
    return undefined;
  }
}
function saveExpanded(pid: string, dbs: Iterable<string>) {
  try {
    const all = JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? "{}");
    all[pid] = [...dbs];
    localStorage.setItem(EXPANDED_KEY, JSON.stringify(all));
  } catch {
    /* best-effort */
  }
}

const PINNED_KEY = "vaaradhi.pinned.v1";

/** Databases (or MySQL schemas) pinned to the top of the tree, per connection. */
function loadPinned(pid: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(PINNED_KEY) ?? "{}")[pid];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
function savePinned(pid: string, names: string[]) {
  try {
    const all = JSON.parse(localStorage.getItem(PINNED_KEY) ?? "{}");
    all[pid] = names;
    localStorage.setItem(PINNED_KEY, JSON.stringify(all));
  } catch {
    /* best-effort */
  }
}

/** Inline style that sets a tab's color token. */
const swatch = (c: TabColor) => ({ "--tc": `var(--tc-${c})` }) as React.CSSProperties;

const docTitle = (d: Doc) =>
  d.kind === "table" ? `${d.schema}.${d.table}` : d.kind === "query" ? d.title : d.kind === "overview" ? "Overview" : "Schema diagram";

const nextId = () => uid("d");

export interface Summary {
  count: number;
  status: SessionClient["status"];
}

interface Props {
  profileId: string;
  initial: SessionClient;
  visible: boolean;
  makeClient: (info: SessionInfo) => SessionClient;
  onSummary: (s: Summary) => void;
  parking: Parking;
}

/** Tabs of an unmounted connection, kept in memory so they come back as they were (minus results). */
interface Snapshot {
  clients: Record<string, SessionClient>;
  focusDb: string;
  docs: Doc[];
  active: string;
  queryCount: number;
  open?: string[];
}

/**
 * Any SQL engine: sidebar tree + document tabs (tables, queries).
 *
 * Sessions are keyed by database. Postgres (`databases`) lists every database at
 * the tree root; expanding one opens its session. MySQL (`schemaScopedQuery`)
 * keeps one tree on the default session ("") and lets a query tab run on a
 * session whose default schema is another one.
 */
export function SqlConnection({ profileId, initial, visible, makeClient, onSummary, parking }: Props) {
  const caps = ENGINES[initial.engine];
  const multiDb = caps.databases;
  const scoped = !!caps.schemaScopedQuery;
  const pane = usePaneWidth(PANES.sidebar);
  const { confirm, dialog } = useConfirm();
  // Engines without databases keep their default session under key "".
  const initialDb = multiDb ? (initial.database ?? "postgres") : "";
  const [snap] = useState(() => parking.get<Snapshot>(profileId));
  const [clients, setClients] = useState<Record<string, SessionClient>>(() => snap?.clients ?? { [initialDb]: initial });
  const [focusDb, setFocusDb] = useState(snap?.focusDb ?? initialDb);
  const [docs, setDocs] = useState<Doc[]>(() =>
    snap?.docs ?? [
      ...(caps.overview ? [{ id: nextId(), db: initialDb, kind: "overview" as const }] : []),
      { id: nextId(), db: initialDb, kind: "query", title: "Query 1", sql: "SELECT now();" },
    ],
  );
  const [active, setActive] = useState(snap?.active ?? docs[0].id);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string>();
  const [colors, setColors] = useState(() => loadColors(profileId));
  const [colorMenu, setColorMenu] = useState<{ id: string; x: number; y: number }>();
  const [treeMenu, setTreeMenu] = useState<{ path: string[]; node: TreeNode; x: number; y: number }>();
  const [reveal, setReveal] = useState<string>();
  const [quickOpen, setQuickOpen] = useState(false);
  const [pinned, setPinned] = useState(() => loadPinned(profileId));
  const togglePin = (name: string) =>
    setPinned((cur) => {
      const next = cur.includes(name) ? cur.filter((x) => x !== name) : [...cur, name];
      savePinned(profileId, next);
      return next;
    });
  // Tab strip overflow: fades on the clipped sides and a list of all tabs.
  const tabsRef = useRef<HTMLDivElement>(null);
  const [clip, setClip] = useState({ left: false, right: false });
  const [tabList, setTabList] = useState<{ x: number; y: number }>();
  const measureTabs = useCallback(() => {
    const el = tabsRef.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setClip((c) => (c.left === left && c.right === right ? c : { left, right }));
  }, []);
  const [treeEpoch, setTreeEpoch] = useState(0);
  /** Reload counters per tree path; a path's children reload when it or any ancestor is bumped. */
  const [epochs, setEpochs] = useState<Record<string, number>>({});
  /** Expanded tree paths (any depth), so a tree remount keeps its shape. Databases among them are remembered. */
  const openPaths = useRef<Set<string>>(
    new Set(snap?.open ?? (multiDb ? (loadExpanded(profileId) ?? [initialDb]) : [])),
  );
  const expandedDbs = () => [...openPaths.current].filter((p) => !p.includes("\u0000"));
  const clientsRef = useRef(clients);
  clientsRef.current = clients;
  const docsRef = useRef(docs);
  docsRef.current = docs;
  const pending = useRef<Record<string, Promise<SessionClient>>>({});
  const queryCount = useRef(snap?.queryCount ?? 1);
  const mounted = useRef(new Set<string>());
  mounted.current.add(active);

  const alive = useRef(false);

  /** Display name of a session key ("" is the profile's default database). */
  const dbLabel = (key: string) => key || initial.database || "default";
  /** Session key for a schema picked in a MySQL query tab: the default schema reuses the default session. */
  const keyFor = (name: string) => (scoped && name === (initial.database ?? "") ? "" : name);

  /** Adopt a client for `db`, or close it when the tab set already has one (no orphan sessions). */
  const adopt = useCallback((db: string, c: SessionClient): SessionClient => {
    const have = clientsRef.current[db];
    if (have && have !== c) {
      void c.close();
      return have;
    }
    clientsRef.current = { ...clientsRef.current, [db]: c };
    setClients((cur) => (cur[db] ? cur : { ...cur, [db]: c }));
    return c;
  }, []);

  const getClient = useCallback(
    (db: string): Promise<SessionClient> => {
      const have = clientsRef.current[db];
      if (have) return Promise.resolve(have);
      pending.current[db] ??= api
        .openSession(profileId, db)
        .then((info) => {
          const c = makeClient(info);
          // Unmounted while opening: hand it to whichever view is (or will be) mounted for this connection.
          if (!alive.current) {
            parking.deliver(profileId, { db, client: c });
            return c;
          }
          return adopt(db, c);
        })
        .finally(() => delete pending.current[db]);
      return pending.current[db];
    },
    [profileId, makeClient, parking, adopt],
  );
  const getClientRef = useRef(getClient);
  getClientRef.current = getClient;

  // Park tabs on unmount (connection evicted from the warm set, see warm.ts).
  const latest = useRef<Snapshot>(null!);
  latest.current = { clients, focusDb, docs, active, queryCount: queryCount.current, open: [...openPaths.current] };
  useEffect(() => {
    alive.current = true;
    const stop = parking.receive(profileId, (item) => {
      const { db, client } = item as { db: string; client: SessionClient };
      adopt(db, client);
    });
    return () => {
      alive.current = false;
      stop();
      parking.park(profileId, latest.current);
    };
  }, [parking, profileId, adopt]);

  // A parked snapshot can have tabs whose session was still opening when it was parked: open what's missing.
  useEffect(() => {
    if (!snap) return;
    for (const db of new Set(snap.docs.map((d) => d.db))) if (!clientsRef.current[db]) getClient(db).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Restore remembered documents once (StrictMode runs effects twice in dev).
  // A parked snapshot is already the full picture.
  const didRestore = useRef(!!snap);
  useEffect(() => {
    if (didRestore.current) return;
    didRestore.current = true;
    const remembered = loadDocs(profileId).slice(0, MAX_DOCS);
    if (!remembered.length) return;
    const restored: Doc[] = remembered.map((r) =>
      r.kind === "table" ? { id: nextId(), ...r } : { id: nextId(), db: r.db, kind: "query", title: `Query ${++queryCount.current}`, sql: "" },
    );
    // The initial empty query stands in for the first remembered query on the same database.
    const dup = restored.findIndex((d) => d.kind === "query" && d.db === initialDb);
    if (dup >= 0) restored.splice(dup, 1);
    setDocs((cur) => [...cur, ...restored]);
    for (const db of new Set(restored.map((d) => d.db))) getClient(db).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => saveDocs(profileId, docs), [profileId, docs]);

  // Sessions are closed by the app on Disconnect (it tracks every client it made);
  // closing them in unmount cleanup breaks under StrictMode's mount/unmount/mount.

  const all = Object.values(clients);
  const status: SessionClient["status"] = all.some((c) => c.status === "lost") ? "lost" : all.some((c) => c.status === "reconnecting") ? "reconnecting" : "ok";
  useEffect(() => onSummary({ count: docs.length, status }), [docs.length, status, onSummary]);

  const openDoc = (doc: Doc) => {
    if (docs.length >= MAX_DOCS) {
      setError(`At most ${MAX_DOCS} tabs per connection`);
      return;
    }
    setDocs((d) => [...d, doc]);
    setActive(doc.id);
    setFocusDb(doc.db);
  };

  const newQuery = (db = focusDb, sql = "") => {
    getClient(db).catch((e) => setError(asApiError(e).message));
    openDoc({ id: nextId(), db, kind: "query", title: `Query ${++queryCount.current}`, sql });
  };

  const openTable = (db: string, schema: string, table: string) => {
    const existing = docs.find((d) => d.kind === "table" && d.db === db && d.schema === schema && d.table === table);
    if (existing) activate(existing.id);
    else openDoc({ id: nextId(), db, kind: "table", schema, table });
  };

  const openSingleton = (kind: "overview" | "diagram", db = focusDb) => {
    const existing = docs.find((d) => d.kind === kind && d.db === db);
    if (existing) activate(existing.id);
    else openDoc({ id: nextId(), db, kind });
  };

  /** Release a database's session once neither a tab nor the expanded tree uses it (the first database always keeps one). */
  const releaseIfUnused = (db: string, rest: Doc[]) => {
    if (db === initialDb || openPaths.current.has(db) || rest.some((d) => d.db === db)) return;
    clientsRef.current[db]?.close();
    const { [db]: _, ...keep } = clientsRef.current;
    clientsRef.current = keep;
    setClients(({ [db]: _x, ...k }) => k);
  };

  /** Point a query tab at another database (its text and results stay). */
  const rebindDoc = (id: string, db: string) =>
    getClient(db)
      .then(() => {
        const cur = docsRef.current;
        const from = cur.find((x) => x.id === id)?.db;
        const next = cur.map((x) => (x.id === id && x.kind === "query" ? { ...x, db } : x));
        setDocs(next);
        setFocusDb(db);
        if (from !== undefined && from !== db) releaseIfUnused(from, next);
      })
      .catch((e) => setError(asApiError(e).message));

  /** Table tabs with unsaved grid edits. */
  const dirty = useRef(new Set<string>());
  /** Close a tab, asking first when it has unsaved edits. */
  const requestClose = async (id: string) => {
    if (dirty.current.has(id)) {
      const d = docs.find((x) => x.id === id);
      const ok = await confirm({ title: "Discard changes", message: `${d ? docTitle(d) : "This tab"} has unsaved changes. Close it and discard them?`, action: "Discard" });
      if (!ok) return;
    }
    dirty.current.delete(id);
    closeDoc(id);
  };

  const closeDoc = (id: string) => {
    const idx = docs.findIndex((d) => d.id === id);
    if (idx < 0) return;
    const closing = docs[idx];
    const rest = docs.filter((d) => d.id !== id);
    setDocs(rest);
    mounted.current.delete(id);
    if (active === id && rest.length) {
      const next = rest[Math.max(0, idx - 1)];
      setActive(next.id);
      setFocusDb(next.db);
    }
    releaseIfUnused(closing.db, rest);
  };

  const activate = (id: string) => {
    setActive(id);
    const d = docs.find((x) => x.id === id);
    if (d) setFocusDb(d.db);
  };

  /** Close every tab on a database, collapse it in the tree and drop its session. */
  const closeDatabase = async (db: string) => {
    const tabs = docs.filter((d) => d.db === db);
    if (tabs.some((d) => (d.kind === "query" && d.sql.trim()) || dirty.current.has(d.id))) {
      const ok = await confirm({ title: "Close database", message: `Close ${tabs.length} tab${tabs.length > 1 ? "s" : ""} on “${db}”? Query text and unsaved edits in them are lost.`, action: "Close" });
      if (!ok) return;
    }
    for (const p of [...openPaths.current]) if (p === db || p.startsWith(db + "\u0000")) openPaths.current.delete(p);
    saveExpanded(profileId, expandedDbs());
    const rest = docsRef.current.filter((d) => d.db !== db);
    for (const d of tabs) mounted.current.delete(d.id);
    setDocs(rest);
    if (tabs.some((d) => d.id === active) && rest.length) {
      setActive(rest[0].id);
      setFocusDb(rest[0].db);
    } else if (focusDb === db) setFocusDb(initialDb);
    setTreeEpoch((n) => n + 1);
    releaseIfUnused(db, rest);
  };

  /** Expand a database in the tree and scroll to it. */
  const revealDb = (db: string) => {
    setFocusDb(db);
    setReveal(undefined);
    requestAnimationFrame(() => setReveal(db));
  };

  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      const i = docs.findIndex((d) => d.id === active);
      if (e.metaKey && e.key === "p") {
        e.preventDefault();
        setQuickOpen(true);
      } else if (e.metaKey && e.key === "t") {
        e.preventDefault();
        newQuery();
      } else if (e.metaKey && e.key === "w") {
        e.preventDefault();
        if (active) void requestClose(active);
      } else if (e.ctrlKey && e.key === "Tab" && docs.length > 1) {
        e.preventDefault();
        activate(docs[(i + (e.shiftKey ? -1 : 1) + docs.length) % docs.length].id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Auto colors only help once tabs span more than one database.
  const tabDbs = new Set(docs.map((d) => d.db));
  const manyDbs = tabDbs.size > 1;
  const choiceOf = (d: Doc): ColorChoice | undefined => (d.kind === "table" ? colors[tableColorKey(d.db, d.schema, d.table)] : d.color);
  const colorOf = (d: Doc): TabColor | undefined => resolveColor(choiceOf(d), manyDbs ? autoColor(d.db) : undefined);
  const setChoice = (d: Doc, c: ColorChoice | undefined) => {
    if (d.kind === "table") setColors(saveColor(profileId, tableColorKey(d.db, d.schema, d.table), c));
    else setDocs((ds) => ds.map((x) => (x.id === d.id ? { ...x, color: c } : x)));
  };
  const menuDoc = colorMenu && docs.find((d) => d.id === colorMenu.id);
  const closeColorMenu = useCallback(() => setColorMenu(undefined), []);
  const closeTabList = useCallback(() => setTabList(undefined), []);
  useEffect(() => {
    measureTabs();
    tabsRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [docs.length, active, measureTabs]);
  useEffect(() => {
    const el = tabsRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measureTabs);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measureTabs]);
  const closeTreeMenu = useCallback(() => setTreeMenu(undefined), []);

  const baseClient = clients[initialDb];
  const activeDoc = docs.find((d) => d.id === active);

  // Tree root: every database (Postgres), or the default session's schemas.
  const load = useCallback(
    async (path: string[]): Promise<TreeNode[]> => {
      if (!multiDb) {
        const c = clientsRef.current[initialDb];
        return c ? c.call<TreeNode[]>({ op: "browse", path }) : [];
      }
      if (!path.length) {
        const c = clientsRef.current[initialDb] ?? (await getClientRef.current(initialDb));
        const list = await c.call<DbEntry[]>({ op: "databases" });
        return list.map((d) => ({ name: d.name, kind: "database", leaf: false }));
      }
      const [db, ...rest] = path;
      const c = await getClientRef.current(db);
      return c.call<TreeNode[]>({ op: "browse", path: rest });
    },
    [multiDb, initialDb],
  );

  const onToggle = (path: string[], open: boolean) => {
    const id = pathId(path);
    if (open) openPaths.current.add(id);
    else openPaths.current.delete(id);
    if (!multiDb || path.length !== 1) return;
    saveExpanded(profileId, expandedDbs());
    if (open) setFocusDb(path[0]);
    else releaseIfUnused(path[0], docsRef.current);
  };

  const epochOf = (path: string[]) => {
    let n = epochs[""] ?? 0;
    for (let i = 1; i <= path.length; i++) n += epochs[pathId(path.slice(0, i))] ?? 0;
    return n;
  };
  const refreshTree = (path: string[]) => setEpochs((e) => ({ ...e, [pathId(path)]: (e[pathId(path)] ?? 0) + 1 }));

  /** Split a tree path into (session key, path within that database). */
  const splitPath = (path: string[]): [string, string[]] => (multiDb ? [path[0], path.slice(1)] : [initialDb, path]);

  const onTreeOpen = (path: string[], node: TreeNode) => {
    const [db, rest] = splitPath(path);
    if (multiDb && path.length === 1) setFocusDb(db);
    if (rest.length === 2 && node.kind !== "column") openTable(db, rest[0], rest[1]);
  };

  const selected = activeDoc
    ? activeDoc.kind === "table"
      ? pathId(multiDb ? [activeDoc.db, activeDoc.schema, activeDoc.table] : [activeDoc.schema, activeDoc.table])
      : multiDb
        ? pathId([activeDoc.db])
        : undefined
    : undefined;

  // Root rows: a pin when pinned, the tab color when tabs use it, and a dot only when the connection has a problem.
  const decorate = (path: string[]) => {
    if (path.length !== 1) return null;
    const name = path[0];
    const c = multiDb ? clients[name] : undefined;
    const color = multiDb && manyDbs && tabDbs.has(name) ? autoColor(name) : undefined;
    return (
      <>
        {pinned.includes(name) && <Pin size={10} className="tree-pin" aria-label="Pinned" />}
        {color && <span className="db-swatch" style={swatch(color)} title="Tabs on this database use this color" />}
        {c && c.status !== "ok" && <span className={`tree-conn ${c.status}`} title={c.status === "lost" ? "Connection lost" : "Reconnecting…"} />}
      </>
    );
  };
  const order = (path: string[], nodes: TreeNode[]) =>
    path.length || !pinned.length
      ? nodes
      : [...nodes.filter((n) => pinned.includes(n.name)).sort((a, b) => pinned.indexOf(a.name) - pinned.indexOf(b.name)), ...nodes.filter((n) => !pinned.includes(n.name))];
  // Databases without an open session are shown muted.
  const rowClass = (path: string[], node: TreeNode) => (multiDb && path.length === 1 && node.kind === "database" && !clients[path[0]] ? "dim" : undefined);

  const treeMenuItems = (path: string[], node: TreeNode): MenuItem[] => {
    const [db, rest] = splitPath(path);
    // MySQL: a query started from a schema runs with that schema as the default.
    const queryDb = scoped && rest[0] ? keyFor(rest[0]) : db;
    const items: MenuItem[] = [];
    if (rest.length === 2 && node.kind !== "column") {
      items.push({ label: "Open", onSelect: () => openTable(db, rest[0], rest[1]) });
      items.push({ label: "New query (SELECT …)", onSelect: () => newQuery(queryDb, selectStar(initial.engine, rest[0], rest[1])) });
      return items;
    }
    items.push({ label: "New query", onSelect: () => newQuery(queryDb) });
    if (!node.leaf && node.kind !== "column") items.push({ label: "Refresh", onSelect: () => refreshTree(path) });
    if (!multiDb && path.length === 1) items.push({ label: pinned.includes(path[0]) ? "Unpin" : "Pin to top", onSelect: () => togglePin(path[0]) });
    if (multiDb && path.length === 1) {
      if (caps.overview) items.push({ label: "Overview", onSelect: () => openSingleton("overview", db) });
      if (caps.diagram) items.push({ label: "Schema diagram", onSelect: () => openSingleton("diagram", db) });
      items.push({ label: pinned.includes(db) ? "Unpin" : "Pin to top", onSelect: () => togglePin(db) });
      items.push({ label: "Close database", danger: true, disabled: db === initialDb, onSelect: () => void closeDatabase(db) });
    }
    return items;
  };

  const treeActions = (path: string[], node: TreeNode) => {
    const [db, rest] = splitPath(path);
    const queryDb = scoped && rest[0] ? keyFor(rest[0]) : db;
    if (rest.length === 2 && node.kind !== "column")
      return [{ label: "New query (SELECT …)", icon: <Play size={11} />, onClick: () => newQuery(queryDb, selectStar(initial.engine, rest[0], rest[1])) }];
    if (node.leaf || node.kind === "column" || rest.length > 1) return [];
    const root = path.length === 1;
    const isPinned = root && pinned.includes(path[0]);
    return [
      ...(root ? [{ label: isPinned ? "Unpin" : "Pin to top", icon: isPinned ? <PinOff size={11} /> : <Pin size={11} />, onClick: () => togglePin(path[0]) }] : []),
      { label: "New query", icon: <SquareTerminal size={11} />, onClick: () => newQuery(queryDb) },
      { label: "Refresh", icon: <RefreshCw size={11} />, onClick: () => refreshTree(path) },
    ];
  };

  // ⌘K: in a query tab it picks the tab's database (QueryDoc), elsewhere it jumps to a database in the tree.
  const queryActive = activeDoc?.kind === "query";
  const pickerList = useMemo(
    () =>
      scoped && baseClient
        ? () => baseClient.call<TreeNode[]>({ op: "browse", path: [] }).then((ns) => ns.map((n) => ({ name: n.name, current: false })))
        : undefined,
    [scoped, baseClient],
  );

  return (
    <div className="pgc" style={pane.columns}>
      {dialog}
      <Splitter state={pane} label="Resize sidebar" />
      <aside className="ws-side">
        {multiDb && baseClient && (
          <DatabasePicker
            client={baseClient}
            current={focusDb}
            active={visible && !queryActive}
            hideButton
            placeholder="Go to database…"
            verb="go to"
            onPick={(db) => revealDb(db)}
            onSwitched={() => {}}
            onOpenInNewTab={(db) => {
              revealDb(db);
              newQuery(db);
            }}
          />
        )}
        <div className="ws-filter">
          <Search size={12} />
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter tables" spellCheck={false} />
          <button className="ws-filter-hint" onClick={() => setQuickOpen(true)} title="Open any table (⌘P)">
            ⌘P
          </button>
        </div>
        {(multiDb || baseClient) && (
          <Tree
            key={treeEpoch}
            load={load}
            filter={filter}
            filterDepth={multiDb ? 2 : 1}
            openPaths={openPaths.current}
            reveal={reveal}
            selected={selected}
            onToggle={onToggle}
            onOpen={onTreeOpen}
            onContextMenu={(path, node, x, y) => setTreeMenu({ path, node, x, y })}
            decorate={decorate}
            order={order}
            rowClass={rowClass}
            actions={treeActions}
            epochOf={epochOf}
          />
        )}
      </aside>

      {quickOpen && (
        <QuickOpen
          sources={Object.entries(clients).filter(([db]) => !scoped || db === initialDb).map(([db, client]) => ({ db, label: dbLabel(db), client }))}
          onPick={(db, schema, table) => openTable(db, schema, table)}
          onClose={() => setQuickOpen(false)}
        />
      )}
      {treeMenu && (
        <ContextMenu x={treeMenu.x} y={treeMenu.y} title={treeMenu.path[treeMenu.path.length - 1]} items={treeMenuItems(treeMenu.path, treeMenu.node)} onClose={closeTreeMenu} />
      )}

      <section className="pgc-main">
        <div className="tabstrip">
        <div
          ref={tabsRef}
          className={`tabbar${clip.left ? " clip-left" : ""}${clip.right ? " clip-right" : ""}`}
          role="tablist"
          onScroll={measureTabs}
          onWheel={(e) => {
            // A plain mouse wheel scrolls the strip sideways.
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY;
          }}
        >
          {docs.map((d) => {
            const color = colorOf(d);
            return (
            <div
              key={d.id}
              role="tab"
              aria-selected={d.id === active}
              className={`tab ${d.id === active ? "active" : ""}`}
              data-color={color}
              style={color ? swatch(color) : undefined}
              onMouseDown={(e) => (e.button === 1 ? void requestClose(d.id) : e.button === 0 ? activate(d.id) : undefined)}
              onContextMenu={(e) => {
                e.preventDefault();
                setColorMenu({ id: d.id, x: e.clientX, y: e.clientY });
              }}
              title={`${dbLabel(d.db)} · ${docTitle(d)} — right-click for a color`}
            >
              {d.kind === "table" ? <Table2 size={12} className="tab-icon" /> : d.kind === "overview" ? <Gauge size={12} className="tab-icon" /> : d.kind === "diagram" ? <Network size={12} className="tab-icon" /> : <Code2 size={12} className="tab-icon" />}
              <span className="tab-label">{d.kind === "table" ? d.table : docTitle(d)}</span>
              {manyDbs && <span className="tab-db">{dbLabel(d.db)}</span>}
              <span className={`tab-dot ${clients[d.db]?.status ?? "reconnecting"}`} />
              <button className="tab-close" aria-label="Close tab" onMouseDown={(e) => e.stopPropagation()} onClick={() => void requestClose(d.id)}>
                <X size={11} />
              </button>
            </div>
            );
          })}
        </div>
        <div className="tab-tools">
          {(clip.left || clip.right) && (
            <button
              className="tab-new"
              aria-label="All tabs"
              title="All tabs"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setTabList({ x: r.left - 160, y: r.bottom + 4 });
              }}
            >
              <ChevronDown size={13} />
            </button>
          )}
          <button className="tab-new" onClick={() => newQuery()} title={`New query on ${dbLabel(focusDb)} (⌘T)`}>
            <Plus size={13} />
          </button>
          {caps.overview && (
            <button className="tab-new" onClick={() => openSingleton("overview")} title={`Overview of ${dbLabel(focusDb)}`}>
              <Gauge size={13} />
            </button>
          )}
          {caps.diagram && (
            <button className="tab-new" onClick={() => openSingleton("diagram")} title={`Schema diagram of ${dbLabel(focusDb)}`}>
              <Network size={13} />
            </button>
          )}
        </div>
        </div>
        {tabList && (
          <ContextMenu
            x={tabList.x}
            y={tabList.y}
            title="Open tabs"
            items={docs.map((d) => ({ label: `${d.id === active ? "● " : ""}${d.kind === "table" ? d.table : docTitle(d)}${manyDbs ? ` · ${dbLabel(d.db)}` : ""}`, onSelect: () => activate(d.id) }))}
            onClose={closeTabList}
          />
        )}

        {menuDoc && colorMenu && (
          <TabColorMenu x={colorMenu.x} y={colorMenu.y} current={choiceOf(menuDoc)} onPick={(c) => setChoice(menuDoc, c)} onClose={closeColorMenu} />
        )}

        {error && (
          <div className="status error page-inset">
            {error}
            <button className="icon-btn sm" onClick={() => setError(undefined)} aria-label="Dismiss">
              <X size={12} />
            </button>
          </div>
        )}

        {docs.length === 0 && (
          <div className="result-empty muted">
            Pick a table on the left, or press ⌘T for a new query.
          </div>
        )}

        {docs.map((d) => {
          if (!mounted.current.has(d.id)) return null;
          const client = clients[d.db];
          const color = colorOf(d);
          return (
            <div key={d.id} className="tab-body" hidden={d.id !== active}>
              {!client ? (
                <div className="result-empty muted">Connecting to {dbLabel(d.db)}…</div>
              ) : (
                <ErrorBoundary scope="this tab">
                  {d.kind === "table" ? (
                    <TableDoc
                      client={client}
                      schema={d.schema}
                      table={d.table}
                      state={d.view}
                      onStateChange={(view) => setDocs((cur) => cur.map((x) => (x.id === d.id && x.kind === "table" ? { ...x, view } : x)))}
                      active={visible && d.id === active}
                      onDirtyChange={(isDirty) => {
                        if (isDirty) dirty.current.add(d.id);
                        else dirty.current.delete(d.id);
                      }}
                    />
                  ) : d.kind === "overview" ? (
                    <OverviewDoc client={client} />
                  ) : d.kind === "diagram" ? (
                    <Suspense fallback={<div className="result-empty muted">Loading diagram…</div>}>
                      <DiagramDoc client={client} onOpenTable={(schema: string, table: string) => openTable(d.db, schema, table)} />
                    </Suspense>
                  ) : (
                    <QueryDoc
                      client={client}
                      active={visible && d.id === active}
                      sql={d.sql}
                      onSqlChange={(sql) => setDocs((cur) => cur.map((x) => (x.id === d.id && x.kind === "query" ? { ...x, sql } : x)))}
                      onSchemaChanged={() => refreshTree(multiDb ? [d.db] : [])}
                      target={
                        multiDb || scoped
                          ? {
                              label: dbLabel(d.db),
                              kind: multiDb ? "database" : "schema",
                              color,
                              baseClient: baseClient ?? client,
                              list: pickerList,
                              onPick: (name) => rebindDoc(d.id, keyFor(name)),
                              onOpenInNewTab: (name) => newQuery(keyFor(name)),
                            }
                          : undefined
                      }
                    />
                  )}
                </ErrorBoundary>
              )}
            </div>
          );
        })}
      </section>
    </div>
  );
}

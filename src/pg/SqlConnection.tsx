import { uid } from "../id";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Code2, Gauge, Network, Plus, Search, Table2, X } from "lucide-react";
import { api, asApiError, type SessionInfo, type TreeNode } from "../api";
import { ErrorBoundary } from "../ErrorBoundary";
import type { SessionClient } from "../session";
import { Splitter } from "../Splitter";
import { PANES, usePaneWidth } from "../pane";
import { ENGINES } from "../types";
import { Tree } from "../Tree";
import type { Parking } from "../warm";
import { DatabasePicker } from "../workspace/DatabasePicker";
import { autoColor, loadColors, resolveColor, saveColor, tableColorKey, type ColorChoice, type TabColor } from "../tabColors";
import { TabColorMenu } from "../TabColorMenu";
import { OverviewDoc } from "./OverviewDoc";
import { QueryDoc } from "./QueryDoc";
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
  sideDb: string;
  docs: Doc[];
  active: string;
  queryCount: number;
}

/** Any SQL engine: sidebar tree for one database + document tabs (tables, queries) across databases. */
export function SqlConnection({ profileId, initial, visible, makeClient, onSummary, parking }: Props) {
  const caps = ENGINES[initial.engine];
  const pane = usePaneWidth(PANES.sidebar);
  // Engines without a database picker keep everything on one session (key "").
  const initialDb = caps.databases ? (initial.database ?? "postgres") : "";
  const [snap] = useState(() => parking.get<Snapshot>(profileId));
  const [clients, setClients] = useState<Record<string, SessionClient>>(() => snap?.clients ?? { [initialDb]: initial });
  const [sideDb, setSideDb] = useState(snap?.sideDb ?? initialDb);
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
  const clientsRef = useRef(clients);
  clientsRef.current = clients;
  const docsRef = useRef(docs);
  docsRef.current = docs;
  const pending = useRef<Record<string, Promise<SessionClient>>>({});
  const queryCount = useRef(snap?.queryCount ?? 1);
  const mounted = useRef(new Set<string>());
  mounted.current.add(active);

  const alive = useRef(false);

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

  // Park tabs on unmount (connection evicted from the warm set, see warm.ts).
  const latest = useRef<Snapshot>(null!);
  latest.current = { clients, sideDb, docs, active, queryCount: queryCount.current };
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
  };

  const newQuery = (db = sideDb) => openDoc({ id: nextId(), db, kind: "query", title: `Query ${++queryCount.current}`, sql: "" });

  const openTable = (schema: string, table: string) => {
    const existing = docs.find((d) => d.kind === "table" && d.db === sideDb && d.schema === schema && d.table === table);
    if (existing) setActive(existing.id);
    else openDoc({ id: nextId(), db: sideDb, kind: "table", schema, table });
  };

  const openOverview = () => {
    const existing = docs.find((d) => d.kind === "overview" && d.db === sideDb);
    if (existing) setActive(existing.id);
    else openDoc({ id: nextId(), db: sideDb, kind: "overview" });
  };

  const openDiagram = () => {
    const existing = docs.find((d) => d.kind === "diagram" && d.db === sideDb);
    if (existing) setActive(existing.id);
    else openDoc({ id: nextId(), db: sideDb, kind: "diagram" });
  };

  /** Release a database's session once no tab uses it (the sidebar database always keeps one). */
  const releaseIfUnused = (db: string, rest: Doc[]) => {
    if (db === sideDb || rest.some((d) => d.db === db)) return;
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
        if (from !== undefined && from !== db) releaseIfUnused(from, next);
      })
      .catch((e) => setError(asApiError(e).message));

  const closeDoc = (id: string) => {
    const idx = docs.findIndex((d) => d.id === id);
    if (idx < 0) return;
    const closing = docs[idx];
    const rest = docs.filter((d) => d.id !== id);
    setDocs(rest);
    mounted.current.delete(id);
    if (active === id && rest.length) setActive(rest[Math.max(0, idx - 1)].id);
    releaseIfUnused(closing.db, rest);
  };

  const activate = (id: string) => {
    setActive(id);
    const d = docs.find((x) => x.id === id);
    if (d && d.db !== sideDb) setSideDb(d.db);
  };

  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      const i = docs.findIndex((d) => d.id === active);
      if (e.metaKey && e.key === "t") {
        e.preventDefault();
        newQuery();
      } else if (e.metaKey && e.key === "w") {
        e.preventDefault();
        if (active) closeDoc(active);
      } else if (e.ctrlKey && e.key === "Tab" && docs.length > 1) {
        e.preventDefault();
        activate(docs[(i + (e.shiftKey ? -1 : 1) + docs.length) % docs.length].id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Auto colors only help once tabs span more than one database.
  const multiDb = new Set(docs.map((d) => d.db)).size > 1;
  const choiceOf = (d: Doc): ColorChoice | undefined => (d.kind === "table" ? colors[tableColorKey(d.db, d.schema, d.table)] : d.color);
  const colorOf = (d: Doc): TabColor | undefined => resolveColor(choiceOf(d), multiDb ? autoColor(d.db) : undefined);
  const setChoice = (d: Doc, c: ColorChoice | undefined) => {
    if (d.kind === "table") setColors(saveColor(profileId, tableColorKey(d.db, d.schema, d.table), c));
    else setDocs((ds) => ds.map((x) => (x.id === d.id ? { ...x, color: c } : x)));
  };
  const menuDoc = colorMenu && docs.find((d) => d.id === colorMenu.id);
  const sideColor = multiDb ? autoColor(sideDb) : undefined;

  const closeColorMenu = useCallback(() => setColorMenu(undefined), []);
  const sideClient = clients[sideDb];
  const load = useMemo(
    () => (path: string[]) => (sideClient ? sideClient.call<TreeNode[]>({ op: "browse", path }) : Promise.resolve([])),
    [sideClient],
  );

  return (
    <div className="pgc" style={pane.columns}>
      <Splitter state={pane} label="Resize sidebar" />
      <aside className="ws-side">
        <div className="ws-side-head">
          {sideColor && <span className="db-swatch" style={swatch(sideColor)} title="Tabs on this database use this color" />}
          {sideClient && caps.databases && (
            <DatabasePicker
              client={sideClient}
              current={sideDb}
              active={visible}
              onPick={async (db) => {
                try {
                  await getClient(db);
                  setSideDb(db);
                } catch (e) {
                  setError(asApiError(e).message);
                }
              }}
              onSwitched={() => {}}
              onOpenInNewTab={async (db) => {
                try {
                  await getClient(db);
                  setSideDb(db);
                  newQuery(db);
                } catch (e) {
                  setError(asApiError(e).message);
                }
              }}
            />
          )}
        </div>
        <div className="ws-filter">
          <Search size={12} />
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter tables" spellCheck={false} />
        </div>
        {sideClient && (
          <Tree
            key={sideDb}
            load={load}
            filter={filter}
            onOpen={(path, node) => {
              if (path.length === 2 && node.kind !== "column") openTable(path[0], path[1]);
            }}
          />
        )}
      </aside>

      <section className="pgc-main">
        <div className="tabbar" role="tablist">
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
              onMouseDown={(e) => (e.button === 1 ? closeDoc(d.id) : e.button === 0 ? activate(d.id) : undefined)}
              onContextMenu={(e) => {
                e.preventDefault();
                setColorMenu({ id: d.id, x: e.clientX, y: e.clientY });
              }}
              title={`${d.db} · ${docTitle(d)} — right-click for a color`}
            >
              {d.kind === "table" ? <Table2 size={12} className="tab-icon" /> : d.kind === "overview" ? <Gauge size={12} className="tab-icon" /> : d.kind === "diagram" ? <Network size={12} className="tab-icon" /> : <Code2 size={12} className="tab-icon" />}
              <span className="tab-label">{d.kind === "table" ? d.table : docTitle(d)}</span>
              {d.db !== sideDb && <span className="tab-db">{d.db}</span>}
              <span className={`tab-dot ${clients[d.db]?.status ?? "reconnecting"}`} />
              <button className="tab-close" aria-label="Close tab" onMouseDown={(e) => e.stopPropagation()} onClick={() => closeDoc(d.id)}>
                <X size={11} />
              </button>
            </div>
            );
          })}
          <button className="tab-new" onClick={() => newQuery()} title="New query (⌘T)">
            <Plus size={13} />
          </button>
          {caps.overview && (
            <button className="tab-new" onClick={openOverview} title="Overview">
              <Gauge size={13} />
            </button>
          )}
          {caps.diagram && (
            <button className="tab-new" onClick={openDiagram} title="Schema diagram">
              <Network size={13} />
            </button>
          )}
        </div>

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
          return (
            <div key={d.id} className="tab-body" hidden={d.id !== active}>
              {!client ? (
                <div className="result-empty muted">Connecting to {d.db}…</div>
              ) : (
                <ErrorBoundary scope="this tab">
                  {d.kind === "table" ? (
                    <TableDoc
                      client={client}
                      schema={d.schema}
                      table={d.table}
                      state={d.view}
                      onStateChange={(view) => setDocs((cur) => cur.map((x) => (x.id === d.id && x.kind === "table" ? { ...x, view } : x)))}
                    />
                  ) : d.kind === "overview" ? (
                    <OverviewDoc client={client} />
                  ) : d.kind === "diagram" ? (
                    <Suspense fallback={<div className="result-empty muted">Loading diagram…</div>}>
                      <DiagramDoc client={client} onOpenTable={openTable} />
                    </Suspense>
                  ) : (
                    <QueryDoc
                      client={client}
                      active={visible && d.id === active}
                      sql={d.sql}
                      onSqlChange={(sql) => setDocs((cur) => cur.map((x) => (x.id === d.id && x.kind === "query" ? { ...x, sql } : x)))}
                      database={caps.databases ? d.db : undefined}
                      sidebarDb={caps.databases && sideDb !== d.db ? sideDb : undefined}
                      onUseSidebarDb={() => rebindDoc(d.id, sideDb)}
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

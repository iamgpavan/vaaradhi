import { uid } from "./id";
import type { Parking } from "./warm";
import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Plus, X } from "lucide-react";
import { api, asApiError, type SessionInfo } from "./api";
import { ErrorBoundary } from "./ErrorBoundary";
import type { Summary } from "./pg/SqlConnection";
import type { SessionClient } from "./session";
import { databaseLabel, ENGINES } from "./types";
import { Workspace } from "./workspace/Workspace";
import { TabbarSlot } from "./tabbarSlot";
import { TabStrip, tabFocus } from "./TabStrip";
import { keys, mod } from "./platform";

interface Tab {
  id: string;
  client: SessionClient;
}

const TABS_KEY = "vaaradhi.tabs.v1";
const MAX_TABS = 8;
const nextId = () => uid("s");

function loadDbs(pid: string): (string | null)[] {
  try {
    return JSON.parse(localStorage.getItem(TABS_KEY) ?? "{}")[pid] ?? [];
  } catch {
    return [];
  }
}
function saveDbs(pid: string, tabs: Tab[]) {
  try {
    const all = JSON.parse(localStorage.getItem(TABS_KEY) ?? "{}");
    all[pid] = tabs.map((t) => t.client.database ?? null);
    localStorage.setItem(TABS_KEY, JSON.stringify(all));
  } catch {
    /* best-effort */
  }
}

interface Props {
  profileId: string;
  initial: SessionClient;
  visible: boolean;
  makeClient: (info: SessionInfo) => SessionClient;
  onSummary: (s: Summary) => void;
  parking: Parking;
}

/** Tabs of an unmounted connection, kept in memory (see warm.ts). */
interface Snapshot {
  tabs: Tab[];
  active: string;
}

/**
 * Redis / Mongo tabs. Redis: one session per tab, each on its own database.
 * Engines with `sharedSession` (Mongo): every tab reuses the first tab's backend
 * session through its own client (own drafts); the session closes with its last tab.
 */
export function SessionTabs({ profileId, initial, visible, makeClient, onSummary, parking }: Props) {
  const [snap] = useState(() => parking.get<Snapshot>(profileId));
  const [tabs, setTabs] = useState<Tab[]>(() => snap?.tabs ?? [{ id: nextId(), client: initial }]);
  // Lazy, so it is not re-evaluated (and cannot throw) on later renders with no tabs.
  const [active, setActive] = useState<string>(() => snap?.active ?? tabs[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const mounted = useRef(new Set<string>());
  mounted.current.add(active);

  const alive = useRef(false);

  const addTab = useCallback(
    async (database?: string, activate = true) => {
      if (tabsRef.current.length >= MAX_TABS) {
        setError(`At most ${MAX_TABS} tabs per connection`);
        return;
      }
      const base = ENGINES[initial.engine].sharedSession ? tabsRef.current[0]?.client : undefined;
      if (base) {
        const tab = { id: nextId(), client: makeClient(base.info) };
        tabsRef.current = [...tabsRef.current, tab];
        setTabs((t) => [...t, tab]);
        if (activate) setActive(tab.id);
        return;
      }
      setBusy(true);
      try {
        const tab = { id: nextId(), client: makeClient(await api.openSession(profileId, database)) };
        // Unmounted while opening: the tab goes to whichever view is (or will be) mounted for this connection.
        if (!alive.current) {
          parking.deliver(profileId, tab);
          return;
        }
        setTabs((t) => [...t, tab]);
        if (activate) setActive(tab.id);
      } catch (e) {
        setError(asApiError(e).message);
      } finally {
        setBusy(false);
      }
    },
    [profileId, makeClient, parking, initial.engine],
  );

  const latest = useRef<Snapshot>(null!);
  latest.current = { tabs, active };
  useEffect(() => {
    alive.current = true;
    const stop = parking.receive(profileId, (item) => {
      const tab = item as Tab;
      if (tabsRef.current.some((t) => t.id === tab.id)) return;
      if (tabsRef.current.length >= MAX_TABS) {
        void tab.client.close();
        return;
      }
      tabsRef.current = [...tabsRef.current, tab];
      setTabs((t) => (t.some((x) => x.id === tab.id) ? t : [...t, tab]));
    });
    return () => {
      alive.current = false;
      stop();
      parking.park(profileId, latest.current);
    };
  }, [parking, profileId]);

  const didRestore = useRef(!!snap);
  useEffect(() => {
    if (didRestore.current) return; // StrictMode runs effects twice in dev
    didRestore.current = true;
    const dbs = loadDbs(profileId);
    let skipped = false;
    for (const db of dbs.slice(0, MAX_TABS)) {
      if (!skipped && db === (initial.database ?? null)) {
        skipped = true;
        continue;
      }
      void addTab(db ?? undefined, false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => saveDbs(profileId, tabs));

  const status: SessionClient["status"] = tabs.some((t) => t.client.status === "lost") ? "lost" : tabs.some((t) => t.client.status === "reconnecting") ? "reconnecting" : "ok";
  useEffect(() => onSummary({ count: tabs.length, status }), [tabs.length, status, onSummary]);

  const closeTab = (id: string) => {
    const idx = tabs.findIndex((t) => t.id === id);
    if (idx < 0 || tabs.length === 1) return; // keep at least one; Disconnect closes the connection
    const rest = tabs.filter((t) => t.id !== id);
    // A shared session stays open while another tab still uses it.
    const sid = tabs[idx].client.info.sessionId;
    if (!rest.some((t) => t.client.info.sessionId === sid)) void tabs[idx].client.close();
    mounted.current.delete(id);
    setTabs(rest);
    if (active === id) setActive(rest[Math.max(0, idx - 1)].id);
  };

  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      const i = tabs.findIndex((t) => t.id === active);
      if (mod(e) && e.key === "t") {
        e.preventDefault();
        addTab(tabs[i]?.client.database);
      } else if (mod(e) && e.key === "w") {
        e.preventDefault();
        closeTab(active);
      } else if (e.ctrlKey && e.key === "Tab" && tabs.length > 1) {
        e.preventDefault();
        setActive(tabs[(i + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length].id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const baseLabel = (t: Tab) => (t.client.database == null ? "all databases" : databaseLabel(t.client.engine, t.client.database));
  // Two tabs on the same database get " · 2", " · 3" in tab order so they can be told apart.
  const label = (t: Tab) => {
    const same = tabs.filter((o) => baseLabel(o) === baseLabel(t));
    const n = same.indexOf(t);
    return same.length > 1 && n > 0 ? `${baseLabel(t)} · ${n + 1}` : baseLabel(t);
  };

  return (
    <div className="session-tabs">
      <TabStrip
        ids={tabs.map((t) => t.id)}
        active={active}
        labelOf={(id) => label(tabs.find((t) => t.id === id)!)}
        onActivate={setActive}
        tools={
          <>
            <button className="tab-new" onClick={() => addTab(tabs.find((t) => t.id === active)?.client.database)} title={keys("New tab (⌘T)")} aria-label="New tab" disabled={busy}>
              {busy ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
            </button>
            <div className="tabbar-slot" ref={setSlot} />
          </>
        }
      >
        {tabs.map((t) => (
          <div
            key={t.id}
            role="tab"
            aria-selected={t.id === active}
            {...tabFocus(t.id === active)}
            className={`tab ${t.id === active ? "active" : ""}`}
            onMouseDown={(e) => (e.button === 1 ? closeTab(t.id) : setActive(t.id))}
          >
            <span className={`tab-dot ${t.client.status}`} />
            <span className="tab-label">{label(t)}</span>
            {tabs.length > 1 && (
              <button className="tab-close" aria-label="Close tab" onMouseDown={(e) => e.stopPropagation()} onClick={() => closeTab(t.id)}>
                <X size={11} />
              </button>
            )}
          </div>
        ))}
      </TabStrip>
      {error && (
        <div className="status error page-inset">
          {error}
          <button className="icon-btn sm" onClick={() => setError(undefined)} aria-label="Dismiss">
            <X size={12} />
          </button>
        </div>
      )}
      {tabs.map((t) =>
        mounted.current.has(t.id) ? (
          <div key={t.id} className="tab-body" hidden={t.id !== active}>
            <ErrorBoundary scope="this tab">
              <TabbarSlot.Provider value={t.id === active ? slot : null}>
                <Workspace client={t.client} active={visible && t.id === active} onOpenInNewTab={(db) => addTab(db)} />
              </TabbarSlot.Provider>
            </ErrorBoundary>
          </div>
        ) : null,
      )}
    </div>
  );
}

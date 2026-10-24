import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { api, asApiError, type SessionInfo } from "./api";
import { ConnectionSheet } from "./ConnectionSheet";
import { ConnectionView, type Tab } from "./ConnectionView";
import { ErrorBoundary } from "./ErrorBoundary";
import { Home } from "./Home";
import { Rail } from "./Rail";
import { SessionClient } from "./session";
import type { Profile } from "./types";

const MAX_TABS = 8;
const TABS_KEY = "vaaradhi.tabs.v1";

interface OpenConn {
  tabs: Tab[];
  active: string;
}

// Remembered tabs: profile id → databases. No secrets, no results.
function loadRemembered(): Record<string, (string | null)[]> {
  try {
    return JSON.parse(localStorage.getItem(TABS_KEY) ?? "{}");
  } catch {
    return {};
  }
}
function saveRemembered(map: Record<string, (string | null)[]>) {
  try {
    localStorage.setItem(TABS_KEY, JSON.stringify(map));
  } catch {
    /* storage unavailable: remembering tabs is best-effort */
  }
}

let tabSeq = 0;
const newTabId = () => `t${++tabSeq}`;

export default function App() {
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [view, setView] = useState<string | "home">("home");
  const [conns, setConns] = useState<Record<string, OpenConn>>({});
  const [order, setOrder] = useState<string[]>([]);
  const [sheet, setSheet] = useState<{ profile?: Profile } | null>(null);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [, setTick] = useState(0);
  const connsRef = useRef(conns);
  connsRef.current = conns;

  const rerender = useCallback(() => setTick((t) => t + 1), []);

  const refresh = () =>
    api
      .listProfiles()
      .then(setProfiles)
      .catch((e) => setError(asApiError(e).message));
  useEffect(() => void refresh(), []);

  // Persist which databases each connection had open.
  useEffect(() => {
    const map = loadRemembered();
    for (const [pid, c] of Object.entries(conns)) map[pid] = c.tabs.map((t) => t.client.database ?? null);
    saveRemembered(map);
  }, [conns]);

  const makeClient = useCallback((info: SessionInfo, pid: string) => new SessionClient(info, pid, rerender), [rerender]);

  const addTab = useCallback(
    async (pid: string, database?: string) => {
      const existing = connsRef.current[pid];
      if (existing && existing.tabs.length >= MAX_TABS) {
        setError(`At most ${MAX_TABS} tabs per connection`);
        return;
      }
      setBusy(pid);
      try {
        const client = makeClient(await api.openSession(pid, database), pid);
        const tab = { id: newTabId(), client };
        setConns((cur) => ({
          ...cur,
          [pid]: { tabs: [...(cur[pid]?.tabs ?? []), tab], active: tab.id },
        }));
        setOrder((o) => (o.includes(pid) ? o : [...o, pid]));
        setView(pid);
      } catch (e) {
        setError(asApiError(e).message);
      } finally {
        setBusy(undefined);
      }
    },
    [makeClient],
  );

  // First connect (from Detail): adopt that session, then restore remembered tabs.
  const onConnected = (p: Profile, info: SessionInfo) => {
    const pid = p.id!;
    const tab = { id: newTabId(), client: makeClient(info, pid) };
    setConns((cur) => ({ ...cur, [pid]: { tabs: [tab], active: tab.id } }));
    setOrder((o) => (o.includes(pid) ? o : [...o, pid]));
    setView(pid);
    const remembered = (loadRemembered()[pid] ?? []).slice(0, MAX_TABS);
    const first = info.database ?? null;
    let skippedFirst = false;
    for (const db of remembered) {
      if (!skippedFirst && db === first) {
        skippedFirst = true;
        continue;
      }
      void addTab(pid, db ?? undefined);
    }
  };

  const closeTab = useCallback((pid: string, tabId: string) => {
    const c = connsRef.current[pid];
    if (!c) return;
    c.tabs.find((t) => t.id === tabId)?.client.close();
    const tabs = c.tabs.filter((t) => t.id !== tabId);
    if (tabs.length === 0) {
      setConns(({ [pid]: _, ...rest }) => rest);
      setOrder((o) => o.filter((x) => x !== pid));
      setView((v) => (v === pid ? "home" : v));
      return;
    }
    const idx = c.tabs.findIndex((t) => t.id === tabId);
    const active = c.active === tabId ? tabs[Math.max(0, idx - 1)].id : c.active;
    setConns((cur) => ({ ...cur, [pid]: { tabs, active } }));
  }, []);

  const disconnect = useCallback((pid: string) => {
    connsRef.current[pid]?.tabs.forEach((t) => t.client.close());
    setConns(({ [pid]: _, ...rest }) => rest);
    setOrder((o) => o.filter((x) => x !== pid));
    setView((v) => (v === pid ? "home" : v));
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey) return;
      if (e.key === "n") {
        e.preventDefault();
        setSheet({});
      } else if (e.key === "0") {
        e.preventDefault();
        setView("home");
      } else if (/^[1-9]$/.test(e.key)) {
        const pid = order[Number(e.key) - 1];
        if (pid) {
          e.preventDefault();
          setView(pid);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [order]);

  const byId = useMemo(() => new Map(profiles.map((p) => [p.id!, p])), [profiles]);
  const groups = useMemo(() => [...new Set(profiles.map((p) => p.group).filter(Boolean) as string[])].sort(), [profiles]);
  const connected = useMemo(() => new Set(Object.keys(conns)), [conns]);
  const railItems = order
    .filter((pid) => byId.has(pid) && conns[pid])
    .map((pid) => {
      const c = conns[pid];
      const status: SessionClient["status"] = c.tabs.some((t) => t.client.status === "lost")
        ? "lost"
        : c.tabs.some((t) => t.client.status === "reconnecting")
          ? "reconnecting"
          : "ok";
      return { profile: byId.get(pid)!, tabs: c.tabs.length, status };
    });

  const toggleFavorite = async (p: Profile) => {
    try {
      await api.saveProfile({ ...p, favorite: !p.favorite });
      refresh();
    } catch (e) {
      setError(asApiError(e).message);
    }
  };

  return (
    <div className="app">
      <Rail open={railItems} active={view} onHome={() => setView("home")} onSelect={setView} onNew={() => setSheet({})} />

      <main className="main">
        {error && (
          <div className="toast error" role="alert">
            <span>{error}</span>
            <button className="icon-btn sm" onClick={() => setError(undefined)} aria-label="Dismiss">
              <X size={12} />
            </button>
          </div>
        )}
        {view === "home" && (
          <ErrorBoundary scope="Home">
            <Home
              profiles={profiles}
              connected={connected}
              onConnected={onConnected}
              onOpen={(p) => setView(p.id!)}
              onEdit={(p) => setSheet({ profile: p })}
              onNew={() => setSheet({})}
              onToggleFavorite={toggleFavorite}
            />
          </ErrorBoundary>
        )}
        {Object.entries(conns).map(([pid, c]) => {
          const profile = byId.get(pid);
          if (!profile) return null;
          return (
            <ErrorBoundary key={pid} scope="this connection">
              <ConnectionView
                profile={profile}
                tabs={c.tabs}
                activeTab={c.active}
                visible={view === pid}
                busy={busy === pid}
                onSelectTab={(id) => setConns((cur) => ({ ...cur, [pid]: { ...cur[pid], active: id } }))}
                onNewTab={(db) => addTab(pid, db)}
                onCloseTab={(id) => closeTab(pid, id)}
                onDisconnect={() => disconnect(pid)}
              />
            </ErrorBoundary>
          );
        })}
      </main>

      {sheet && (
        <ConnectionSheet
          initial={sheet.profile}
          groups={groups}
          onClose={() => setSheet(null)}
          onSaved={(p) => {
            // Settings changed: drop live sessions so the next connect uses them.
            if (p.id && conns[p.id]) disconnect(p.id);
            setSheet(null);
            refresh();
          }}
          onDeleted={() => {
            if (sheet.profile?.id) disconnect(sheet.profile.id);
            setSheet(null);
            refresh();
          }}
        />
      )}
    </div>
  );
}

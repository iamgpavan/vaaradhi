import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ShortcutsSheet } from "./ShortcutsSheet";
import { UpdateBanner } from "./UpdateBanner";
import { X } from "lucide-react";
import { api, asApiError, type SessionInfo } from "./api";
import { ConnectionSheet } from "./ConnectionSheet";
import { ConnectionView } from "./ConnectionView";
import { ErrorBoundary } from "./ErrorBoundary";
import { Home } from "./Home";
import type { Summary } from "./pg/SqlConnection";
import { Rail } from "./Rail";
import { SessionClient } from "./session";
import type { Profile } from "./types";
import { holdUnseen, Parking, touch, warmSet } from "./warm";
import { mod } from "./platform";

const PROD_IDLE_MS = 15 * 60 * 1000;

interface OpenConn {
  initial: SessionClient;
  summary: Summary;
}

export default function App() {
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [view, setView] = useState<string | "home">("home");
  const [conns, setConns] = useState<Record<string, OpenConn>>({});
  const [order, setOrder] = useState<string[]>([]);
  const [sheet, setSheet] = useState<{ profile?: Profile } | null>(null);
  const [shortcuts, setShortcuts] = useState(false);
  const closeShortcuts = useCallback(() => setShortcuts(false), []);
  const [error, setError] = useState<string>();
  // Most recently viewed connections first; decides which views stay mounted.
  const [mru, setMru] = useState<string[]>([]);
  useEffect(() => {
    if (view !== "home") setMru((m) => (m[0] === view ? m : touch(m, view)));
  }, [view]);
  const parking = useMemo(() => new Parking(), []);
  const [, setTick] = useState(0);
  const rerender = useCallback(() => setTick((t) => t + 1), []);

  const refresh = () =>
    api
      .listProfiles()
      .then(setProfiles)
      .catch((e) => setError(asApiError(e).message));
  useEffect(() => void refresh(), []);

  // Stable per profile so child effects don't re-run every render.
  const makers = useMemo(() => new Map<string, (info: SessionInfo) => SessionClient>(), []);
  // Every client made for a connection, so Disconnect can close them all.
  const clientsByConn = useMemo(() => new Map<string, Set<SessionClient>>(), []);
  /** Disconnected connections: a session that finishes opening after that is closed at once. */
  const closed = useRef(new Set<string>());
  const makerFor = (pid: string) => {
    let m = makers.get(pid);
    if (!m) {
      m = (info: SessionInfo) => {
        const c = new SessionClient(info, pid, rerender);
        if (closed.current.has(pid)) {
          void c.close();
          return c;
        }
        if (!clientsByConn.has(pid)) clientsByConn.set(pid, new Set());
        clientsByConn.get(pid)!.add(c);
        return c;
      };
      makers.set(pid, m);
    }
    return m;
  };
  const summaryHandlers = useMemo(() => new Map<string, (s: Summary) => void>(), []);
  const summaryFor = (pid: string) => {
    let h = summaryHandlers.get(pid);
    if (!h) {
      h = (s: Summary) => setConns((cur) => (cur[pid] ? { ...cur, [pid]: { ...cur[pid], summary: s } } : cur));
      summaryHandlers.set(pid, h);
    }
    return h;
  };

  const onConnected = (p: Profile, info: SessionInfo) => {
    const pid = p.id!;
    closed.current.delete(pid);
    parking.drop(pid); // fresh sessions: never restore tabs bound to closed ones
    setConns((cur) => ({ ...cur, [pid]: { initial: makerFor(pid)(info), summary: { count: 1, status: "ok" } } }));
    setOrder((o) => (o.includes(pid) ? o : [...o, pid]));
    setView(pid);
  };

  // Unmounting the ConnectionView closes all of its sessions.
  const disconnect = useCallback((pid: string) => {
    closed.current.add(pid);
    clientsByConn.get(pid)?.forEach((c) => c.close());
    clientsByConn.delete(pid);
    // Also close any session of this profile the UI lost track of.
    void api.closeProfileSessions(pid).catch(() => {});
    parking.drop(pid);
    setConns(({ [pid]: _, ...rest }) => rest);
    setOrder((o) => o.filter((x) => x !== pid));
    setView((v) => (v === pid ? "home" : v));
  }, [clientsByConn, parking]);

  // Production connections close after 15 idle minutes, so an unattended Mac
  // never sits on an open production session.
  const lastActive = useRef(Date.now());
  const connsRef = useRef(conns);
  connsRef.current = conns;
  const profilesRef = useRef(profiles);
  profilesRef.current = profiles;
  useEffect(() => {
    const touch = () => (lastActive.current = Date.now());
    const events = ["keydown", "mousedown", "wheel"] as const;
    events.forEach((ev) => window.addEventListener(ev, touch, { passive: true }));
    const timer = setInterval(() => {
      if (Date.now() - lastActive.current < PROD_IDLE_MS) return;
      const prod = Object.keys(connsRef.current).filter((pid) => profilesRef.current.find((p) => p.id === pid)?.environment === "prod");
      if (!prod.length) return;
      prod.forEach(disconnect);
      setError("Production connections were closed after 15 minutes of inactivity.");
    }, 30_000);
    return () => {
      events.forEach((ev) => window.removeEventListener(ev, touch));
      clearInterval(timer);
    };
  }, [disconnect]);

  // Rail order: pinned connections first (connected or not), then other open ones as opened.
  const pinnedIds = useMemo(
    () => profiles.filter((p) => p.pinned && p.id).sort((a, b) => a.name.localeCompare(b.name)).map((p) => p.id!),
    [profiles],
  );
  const railOrder = useMemo(() => [...pinnedIds, ...order.filter((pid) => !pinnedIds.includes(pid))], [pinnedIds, order]);
  /** A pinned connection that is not open yet: Home connects it, through its usual checks. */
  const [connectRequest, setConnectRequest] = useState<string>();
  const openFromRail = useCallback(
    (pid: string) => {
      if (connsRef.current[pid]) return setView(pid);
      setView("home");
      setConnectRequest(pid);
    },
    [],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!mod(e)) return;
      if (e.key === "/") {
        e.preventDefault();
        setShortcuts((v) => !v);
      } else if (e.key === "n") {
        e.preventDefault();
        setSheet({});
      } else if (e.key === "0") {
        e.preventDefault();
        setView("home");
      } else if (/^[1-9]$/.test(e.key)) {
        const pid = railOrder[Number(e.key) - 1];
        if (pid) {
          e.preventDefault();
          openFromRail(pid);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [railOrder, openFromRail]);

  const byId = useMemo(() => new Map(profiles.map((p) => [p.id!, p])), [profiles]);
  const groups = useMemo(() => [...new Set(profiles.map((p) => p.group).filter(Boolean) as string[])].sort(), [profiles]);
  const activePid = view === "home" ? undefined : view;
  const isBusy = (pid: string) => [...(clientsByConn.get(pid) ?? [])].some((c) => c.busy);
  // Connections left with work in flight stay mounted until viewed again, so the result isn't dropped.
  const held = useRef(new Set<string>());
  holdUnseen(held.current, Object.keys(conns), activePid, isBusy);
  const warm = warmSet(mru, Object.keys(conns), activePid, (pid) => isBusy(pid) || held.current.has(pid));
  const connected = useMemo(() => new Set(Object.keys(conns)), [conns]);
  const railItems = railOrder
    .filter((pid) => byId.has(pid) && (conns[pid] || byId.get(pid)!.pinned))
    .map((pid) => ({ profile: byId.get(pid)!, tabs: conns[pid]?.summary.count ?? 0, status: conns[pid]?.summary.status, pinned: !!byId.get(pid)!.pinned }));

  const toggleFavorite = async (p: Profile) => {
    try {
      await api.saveProfile({ ...p, favorite: !p.favorite });
      refresh();
    } catch (e) {
      setError(asApiError(e).message);
    }
  };
  const togglePin = async (p: Profile) => {
    try {
      await api.saveProfile({ ...p, pinned: !p.pinned });
      refresh();
    } catch (e) {
      setError(asApiError(e).message);
    }
  };

  return (
    <div className="app">
      <Rail
        items={railItems}
        active={view}
        onHome={() => setView("home")}
        onSelect={openFromRail}
        onNew={() => setSheet({})}
        onDisconnect={disconnect}
        onTogglePin={(pid) => {
          const p = byId.get(pid);
          if (p) void togglePin(p);
        }}
      />

      <main className="main">
        <UpdateBanner />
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
              onTogglePin={togglePin}
              connectRequest={connectRequest}
              onConnectRequestHandled={() => setConnectRequest(undefined)}
              onDisconnect={(p) => p.id && disconnect(p.id)}
            />
          </ErrorBoundary>
        )}
        {Object.entries(conns).map(([pid, c]) => {
          const profile = byId.get(pid);
          if (!profile || !warm.has(pid)) return null;
          return (
            // Reload starts from a clean slate: the parked tabs may be what crashed.
            <ErrorBoundary key={pid} scope="this connection" onReset={() => parking.drop(pid)}>
              <ConnectionView
                profile={profile}
                initial={c.initial}
                visible={view === pid}
                makeClient={makerFor(pid)}
                onSummary={summaryFor(pid)}
                onDisconnect={() => disconnect(pid)}
                parking={parking}
              />
            </ErrorBoundary>
          );
        })}
      </main>

      {shortcuts && <ShortcutsSheet onClose={closeShortcuts} />}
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

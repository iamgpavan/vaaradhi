import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Search, ShieldCheck } from "lucide-react";
import { api, asApiError } from "./api";
import { ErrorBoundary } from "./ErrorBoundary";
import { SessionClient } from "./session";
import { ConnectionSheet } from "./ConnectionSheet";
import { Detail } from "./Detail";
import { EngineIcon, Kbd } from "./ui";
import { Workspace } from "./workspace/Workspace";
import type { Environment, Profile } from "./types";

const ENV_ORDER: Environment[] = ["prod", "stage", "uat", "dev", "local"];

export default function App() {
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [sheet, setSheet] = useState<{ profile?: Profile } | null>(null);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string>();
  const [sessions, setSessions] = useState<Record<string, SessionClient>>({});
  // Bumped when a client's status changes so the header re-renders.
  const [, setTick] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);

  const refresh = () =>
    api
      .listProfiles()
      .then(setProfiles)
      .catch((e) => setError(asApiError(e).message));
  useEffect(() => void refresh(), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey) return;
      if (e.key === "n") {
        e.preventDefault();
        setSheet({});
      } else if (e.key === "k") {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = profiles.filter((p) => !q || p.name.toLowerCase().includes(q) || p.host.toLowerCase().includes(q));
    return ENV_ORDER.map((env) => ({ env, items: match.filter((p) => p.environment === env) })).filter((g) => g.items.length);
  }, [profiles, query]);

  const selected = profiles.find((p) => p.id === selectedId);
  const session = selectedId ? sessions[selectedId] : undefined;

  const disconnect = (profileId: string) => {
    sessions[profileId]?.close();
    setSessions(({ [profileId]: _, ...rest }) => rest);
  };

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="drag" data-tauri-drag-region />
        <div className="search">
          <Search size={13} />
          <input ref={searchRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search" spellCheck={false} />
          <Kbd>⌘K</Kbd>
        </div>

        <nav className="conn-list">
          {groups.map((g) => (
            <div key={g.env} className="group">
              <div className="group-title">
                <span className={`dot env-${g.env}`} />
                {g.env}
              </div>
              {g.items.map((p) => (
                <button
                  key={p.id}
                  className={`conn ${selectedId === p.id ? "active" : ""}`}
                  onClick={() => setSelectedId(p.id)}
                  onDoubleClick={() => setSheet({ profile: p })}
                >
                  <EngineIcon engine={p.engine} size="sm" />
                  <span className="conn-name">{p.name}</span>
                  {p.ssh && <span className="conn-tag">SSH</span>}
                  {p.id && sessions[p.id] && <span className={`live-dot ${sessions[p.id].status}`} title="Connected" />}
                </button>
              ))}
            </div>
          ))}
          {profiles.length > 0 && groups.length === 0 && <p className="muted small pad">No matches</p>}
        </nav>

        <div className="sidebar-foot">
          <button className="new-btn" onClick={() => setSheet({})}>
            <Plus size={14} /> New connection <Kbd>⌘N</Kbd>
          </button>
        </div>
      </aside>

      <main className="main">
        <div className="drag" data-tauri-drag-region />
        {error && <div className="status error page">{error}</div>}
        <ErrorBoundary scope="this view" resetKey={selectedId}>
        {selected && session ? (
          <Workspace key={selected.id} profile={selected} client={session} onDisconnect={() => disconnect(selected.id!)} />
        ) : selected ? (
          <Detail
            key={selected.id}
            profile={selected}
            onEdit={() => setSheet({ profile: selected })}
            onConnected={(info) => {
              const client = new SessionClient(info, selected.id!, () => setTick((t) => t + 1));
              setSessions((cur) => ({ ...cur, [selected.id!]: client }));
            }}
          />
        ) : (
          <div className="empty">
            <div className="mark">
              <span>వా</span>
            </div>
            <h1>Vaaradhi</h1>
            <p className="muted">One bridge to PostgreSQL, Redis and MongoDB.</p>
            <button className="btn primary lg" onClick={() => setSheet({})}>
              <Plus size={15} /> New connection
            </button>
            <p className="empty-foot muted">
              <ShieldCheck size={13} /> Secrets in Keychain · Host keys verified · No telemetry
            </p>
          </div>
        )}
        </ErrorBoundary>
      </main>

      {sheet && (
        <ConnectionSheet
          initial={sheet.profile}
          onClose={() => setSheet(null)}
          onSaved={(p) => {
            // Settings changed: drop any live session so the next connect uses them.
            if (p.id && sessions[p.id]) disconnect(p.id);
            setSelectedId(p.id);
            setSheet(null);
            refresh();
          }}
          onDeleted={() => {
            if (sheet.profile?.id) disconnect(sheet.profile.id);
            setSelectedId(undefined);
            setSheet(null);
            refresh();
          }}
        />
      )}
    </div>
  );
}

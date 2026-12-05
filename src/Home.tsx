import { useEffect, useMemo, useRef, useState } from "react";
import { Pin, Plus, Power, Search, ShieldCheck, Star } from "lucide-react";
import { Detail } from "./Detail";
import { Splitter } from "./Splitter";
import { PANES, usePaneWidth } from "./pane";
import type { SessionInfo } from "./api";
import { EngineIcon, EnvBadge, Kbd } from "./ui";
import type { Environment, Profile } from "./types";
import { mod, platform } from "./platform";

const ENV_RANK: Record<Environment, number> = { prod: 0, stage: 1, uat: 2, dev: 3, local: 4 };

interface Props {
  profiles: Profile[];
  connected: Set<string>;
  onConnected: (p: Profile, s: SessionInfo) => void;
  onOpen: (p: Profile) => void;
  onEdit: (p: Profile) => void;
  onNew: () => void;
  onToggleFavorite: (p: Profile) => void;
  onTogglePin: (p: Profile) => void;
  /** A pinned rail tile was clicked for a connection that is not open: connect it. */
  connectRequest?: string;
  onConnectRequestHandled?: () => void;
  onDisconnect: (p: Profile) => void;
}

export function Home({ profiles, connected, onConnected, onOpen, onEdit, onNew, onToggleFavorite, onTogglePin, connectRequest, onConnectRequestHandled, onDisconnect }: Props) {
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string>();
  /** Profile to connect as soon as its detail pane is up (double-click or Enter). */
  const [pendingConnect, setPendingConnect] = useState<string>();
  const pane = usePaneWidth(PANES.home);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (mod(e) && e.key === "k") {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const sections = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = profiles
      .filter((p) => !q || [p.name, p.host, p.group ?? "", p.environment].some((f) => f.toLowerCase().includes(q)))
      .sort((a, b) => ENV_RANK[a.environment] - ENV_RANK[b.environment] || a.name.localeCompare(b.name));
    const out: { title: string; items: Profile[] }[] = [];
    const favs = match.filter((p) => p.favorite);
    if (favs.length) out.push({ title: "Favorites", items: favs });
    const groups = [...new Set(match.map((p) => p.group).filter(Boolean) as string[])].sort();
    for (const g of groups) out.push({ title: g, items: match.filter((p) => p.group === g) });
    const rest = match.filter((p) => !p.group);
    if (rest.length) out.push({ title: groups.length ? "Other" : "Connections", items: rest });
    return out;
  }, [profiles, query]);

  const selected = profiles.find((p) => p.id === selectedId);

  /** Open a connected profile, or select and connect one that is not. */
  const activate = (p: Profile) => {
    if (connected.has(p.id!)) return onOpen(p);
    setSelectedId(p.id);
    setPendingConnect(p.id);
  };

  useEffect(() => {
    if (!connectRequest) return;
    const p = profiles.find((x) => x.id === connectRequest);
    if (p) activate(p);
    onConnectRequestHandled?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectRequest]);

  if (profiles.length === 0) {
    return (
      <div className="empty">
        <div className="mark">
          <span>వా</span>
        </div>
        <h1>Vaaradhi</h1>
        <p className="muted">One bridge to all your databases.</p>
        <button className="btn primary lg" onClick={onNew}>
          <Plus size={15} /> New connection
        </button>
        <p className="empty-foot muted">
          <ShieldCheck size={13} /> Secrets in {platform.secretStore} · Host keys verified · No telemetry
        </p>
      </div>
    );
  }

  return (
    <div className="home" style={pane.columns}>
      <Splitter state={pane} label="Resize connection list" />
      <section className="home-list">
        <header className="home-head" data-tauri-drag-region>
          <div className="search home-search">
            <Search size={13} />
            <input ref={searchRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search connections" spellCheck={false} />
            <Kbd>⌘K</Kbd>
          </div>
          <button className="btn primary sm" onClick={onNew}>
            <Plus size={13} /> New
          </button>
        </header>
        <div className="home-sections">
          {sections.map((sec) => (
            <div key={sec.title} className="home-section">
              <div className="group-title">{sec.title}</div>
              {sec.items.map((p) => (
                <div
                  key={`${sec.title}:${p.id}`}
                  role="button"
                  tabIndex={0}
                  className={`home-row ${selectedId === p.id ? "active" : ""}`}
                  title="Double-click or press Enter to connect"
                  onClick={() => setSelectedId(p.id)}
                  onDoubleClick={(e) => {
                    // Double-clicking the star toggles it twice; it must not also connect.
                    if ((e.target as HTMLElement).closest("button")) return;
                    activate(p);
                  }}
                  onKeyDown={(e) => {
                    // Keys on the nested star button belong to it (Enter/Space toggle the favorite).
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter") activate(p);
                    else if (e.key === " ") {
                      e.preventDefault();
                      setSelectedId(p.id);
                    }
                  }}
                >
                  <button
                    className={`star ${p.favorite ? "on" : ""}`}
                    title={p.favorite ? "Remove from favorites" : "Add to favorites"}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleFavorite(p);
                    }}
                  >
                    <Star size={13} />
                  </button>
                  <EngineIcon engine={p.engine} size="sm" />
                  {/* Name on top, host underneath: the name gets the full width on any list size. */}
                  <span className="home-text">
                    <span className="conn-name" title={p.name}>{p.name}</span>
                    <span className="home-host muted mono" title={p.path ?? `${p.ssh ? `${p.ssh.host} → ` : ""}${p.host}`}>{p.path ?? `${p.ssh ? `${p.ssh.host} → ` : ""}${p.host}`}</span>
                  </span>
                  {/* Always present, so the badge column lines up whether or not a row is connected. */}
                  <span className="home-status">
                    <button
                      className={`row-pin ${p.pinned ? "on" : ""}`}
                      title={p.pinned ? "Unpin from the left rail" : "Pin to the left rail"}
                      aria-label={p.pinned ? `Unpin ${p.name}` : `Pin ${p.name}`}
                      aria-pressed={!!p.pinned}
                      onClick={(e) => {
                        e.stopPropagation();
                        onTogglePin(p);
                      }}
                    >
                      <Pin size={12} />
                    </button>
                    {connected.has(p.id!) && <span className="live-dot ok" title="Connected" />}
                    {connected.has(p.id!) && (
                      <button
                        className="row-disconnect"
                        title={`Disconnect ${p.name}`}
                        aria-label={`Disconnect ${p.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onDisconnect(p);
                        }}
                      >
                        <Power size={12} />
                      </button>
                    )}
                  </span>
                  <EnvBadge env={p.environment} />
                </div>
              ))}
            </div>
          ))}
          {sections.length === 0 && <p className="muted pad">No connections match “{query}”</p>}
        </div>
      </section>
      <section className="home-detail">
        <div className="drag" data-tauri-drag-region />
        {selected ? (
          connected.has(selected.id!) ? (
            <div className="empty small-empty">
              <p className="muted">{selected.name} is connected.</p>
              <div className="inline">
                <button className="btn primary" onClick={() => onOpen(selected)}>
                  Open
                </button>
                <button className="btn" onClick={() => onDisconnect(selected)}>
                  <Power size={12} /> Disconnect
                </button>
              </div>
            </div>
          ) : (
            <Detail
              key={selected.id}
              profile={selected}
              onEdit={() => onEdit(selected)}
              onConnected={(s) => onConnected(selected, s)}
              autoConnect={pendingConnect === selected.id}
              onAutoConnect={() => setPendingConnect(undefined)}
            />
          )
        ) : (
          <div className="empty small-empty">
            <p className="muted">Select a connection</p>
            <p className="muted small">
              <Kbd>⌘K</Kbd> to search, double-click to connect, or <b>New</b> to add one
            </p>
          </div>
        )}
      </section>
    </div>
  );
}

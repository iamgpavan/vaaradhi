import { useEffect, useRef } from "react";
import { Loader2, Lock, Plus, Power, X } from "lucide-react";
import { ErrorBoundary } from "./ErrorBoundary";
import type { SessionClient } from "./session";
import type { Profile } from "./types";
import { EngineIcon, EnvBadge } from "./ui";
import { Workspace } from "./workspace/Workspace";

export interface Tab {
  id: string;
  client: SessionClient;
}

interface Props {
  profile: Profile;
  tabs: Tab[];
  activeTab: string;
  visible: boolean;
  busy: boolean;
  onSelectTab: (id: string) => void;
  onNewTab: (database?: string) => void;
  onCloseTab: (id: string) => void;
  onDisconnect: () => void;
}

const tabLabel = (t: Tab) => {
  const db = t.client.database;
  if (t.client.engine === "redis") return `db${db ?? 0}`;
  return db ?? "default";
};

export function ConnectionView({ profile, tabs, activeTab, visible, busy, onSelectTab, onNewTab, onCloseTab, onDisconnect }: Props) {
  const mounted = useRef(new Set<string>());
  mounted.current.add(activeTab);

  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      const i = tabs.findIndex((t) => t.id === activeTab);
      if (e.metaKey && e.key === "t") {
        e.preventDefault();
        onNewTab(tabs[i]?.client.database);
      } else if (e.metaKey && e.key === "w") {
        e.preventDefault();
        onCloseTab(activeTab);
      } else if (e.ctrlKey && e.key === "Tab" && tabs.length > 1) {
        e.preventDefault();
        const next = (i + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length;
        onSelectTab(tabs[next].id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [visible, tabs, activeTab, onNewTab, onCloseTab, onSelectTab]);

  const server = tabs[0]?.client.info.server;

  return (
    <div className={`conn-view env-${profile.environment}`} hidden={!visible}>
      <header className="ws-head" data-tauri-drag-region>
        <EngineIcon engine={profile.engine} size="sm" />
        <span className="ws-name">{profile.name}</span>
        <EnvBadge env={profile.environment} />
        {server && <span className="ws-server muted">{server}</span>}
        {profile.readOnly && (
          <span className="ro-pill">
            <Lock size={11} /> Read-only
          </span>
        )}
        <span className="spacer" />
        <button className="btn ghost sm" onClick={onDisconnect}>
          <Power size={12} /> Disconnect
        </button>
      </header>

      <div className="tabbar" role="tablist">
        {tabs.map((t) => (
          <div
            key={t.id}
            role="tab"
            aria-selected={t.id === activeTab}
            className={`tab ${t.id === activeTab ? "active" : ""}`}
            onMouseDown={(e) => {
              if (e.button === 1) onCloseTab(t.id);
              else onSelectTab(t.id);
            }}
            title={tabLabel(t)}
          >
            <span className={`tab-dot ${t.client.status}`} />
            <span className="tab-label">{tabLabel(t)}</span>
            <button
              className="tab-close"
              aria-label="Close tab"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => onCloseTab(t.id)}
            >
              <X size={11} />
            </button>
          </div>
        ))}
        <button className="tab-new" onClick={() => onNewTab(tabs.find((t) => t.id === activeTab)?.client.database)} title="New tab (⌘T)" disabled={busy}>
          {busy ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
        </button>
      </div>

      {tabs.map((t) =>
        // Tabs mount on first visit and then stay mounted, so editors and results survive switching.
        mounted.current.has(t.id) ? (
          <div key={t.id} className="tab-body" hidden={t.id !== activeTab}>
            <ErrorBoundary scope="this tab">
              <Workspace client={t.client} active={visible && t.id === activeTab} onOpenInNewTab={(db) => onNewTab(db)} />
            </ErrorBoundary>
          </div>
        ) : null,
      )}
    </div>
  );
}

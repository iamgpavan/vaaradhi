import { useEffect, useRef, useState } from "react";
import { Droplet, House, Info, Monitor, Moon, Pin, PinOff, Plus, Power, Square, Sun } from "lucide-react";
import { applyAppearance, applyTheme, loadAppearance, loadTheme, nextTheme, type Appearance, type Theme } from "./appearance";
import type { SessionClient } from "./session";
import type { Profile } from "./types";
import { EngineIcon } from "./ui";
import { About } from "./About";
import { keys, platform } from "./platform";

export interface RailItem {
  profile: Profile;
  tabs: number;
  /** Undefined while a pinned connection is not open. */
  status?: SessionClient["status"];
  pinned: boolean;
}

interface Props {
  items: RailItem[];
  active: string | "home";
  onHome: () => void;
  /** Open a connection; a pinned one that is not open is connected first. */
  onSelect: (profileId: string) => void;
  onNew: () => void;
  onDisconnect: (profileId: string) => void;
  onTogglePin: (profileId: string) => void;
}

/** Far-left rail: Home, then pinned connections, then other open ones (⌘1–9). */
export function Rail({ items, active, onHome, onSelect, onNew, onDisconnect, onTogglePin }: Props) {
  const [menu, setMenu] = useState<{ id: string; name: string; x: number; y: number; open: boolean; pinned: boolean }>();
  const [appearance, setAppearance] = useState<Appearance>(loadAppearance);
  const toggleAppearance = () => {
    const next = appearance === "glass" ? "solid" : "glass";
    applyAppearance(next);
    setAppearance(next);
  };
  const [theme, setTheme] = useState<Theme>(loadTheme);
  const cycleTheme = () => {
    const next = nextTheme(theme);
    applyTheme(next);
    setTheme(next);
  };
  const [about, setAbout] = useState(false);
  const ThemeIcon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;
  const themeName = theme === "light" ? "Light" : theme === "dark" ? "Dark" : "System";
  return (
    <nav className="rail" aria-label="Open connections">
      <div className="rail-drag" data-tauri-drag-region />
      <button className={`rail-btn ${active === "home" ? "active" : ""}`} onClick={onHome} title={keys("Home (⌘0)")}>
        <House size={17} />
      </button>
      {items.length > 0 && <div className="rail-sep" />}
      <div className="rail-list">
        {items.map(({ profile, tabs, status, pinned }, i) => (
          <button
            key={profile.id}
            className={`rail-tile env-${profile.environment} ${active === profile.id ? "active" : ""} ${status ? "" : "idle"}`}
            onClick={() => onSelect(profile.id!)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ id: profile.id!, name: profile.name, x: e.clientX, y: e.clientY, open: !!status, pinned });
            }}
            title={`${profile.name}${status ? "" : " (click to connect)"}${i < 9 ? keys(` (⌘${i + 1})`) : ""}`}
          >
            <EngineIcon engine={profile.engine} size="md" />
            {status && <span className={`rail-status ${status}`} />}
            {pinned && !status && <span className="rail-pin" aria-label="pinned"><Pin size={8} /></span>}
            {tabs > 1 && <span className="rail-count">{tabs}</span>}
            <span className="rail-label">{profile.name}</span>
          </button>
        ))}
      </div>
      <button className={`rail-btn ${about ? "active" : ""}`} onMouseDown={(e) => about && e.stopPropagation()} onClick={() => setAbout(!about)} title="About and updates" aria-label="About and updates">
        <Info size={16} />
      </button>
      {about && <About onClose={() => setAbout(false)} />}
      <button
        className="rail-btn"
        onClick={cycleTheme}
        title={`Theme: ${themeName} (click to change)`}
        aria-label="Change theme"
      >
        <ThemeIcon size={16} />
      </button>
      {platform.isMac && (
        <button
          className="rail-btn"
          onClick={toggleAppearance}
          title={appearance === "glass" ? "Appearance: Glass (switch to Solid)" : "Appearance: Solid (switch to Glass)"}
          aria-label="Toggle glass appearance"
        >
          {appearance === "glass" ? <Droplet size={16} /> : <Square size={16} />}
        </button>
      )}
      <button className="rail-btn" onClick={onNew} title={keys("New connection (⌘N)")}>
        <Plus size={17} />
      </button>
      {menu && (
        <ConnMenu
          {...menu}
          onDisconnect={menu.open ? () => onDisconnect(menu.id) : undefined}
          onTogglePin={() => onTogglePin(menu.id)}
          onClose={() => setMenu(undefined)}
        />
      )}
    </nav>
  );
}

/** Right-click menu on a connection's tile. */
function ConnMenu({ name, x, y, pinned, onDisconnect, onTogglePin, onClose }: { name: string; x: number; y: number; pinned: boolean; onDisconnect?: () => void; onTogglePin: () => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", key);
    ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => {
      window.removeEventListener("mousedown", away);
      window.removeEventListener("keydown", key);
    };
  }, [onClose]);
  return (
    <div ref={ref} className="tab-menu" role="menu" aria-label={name} style={{ left: x, top: Math.min(y, window.innerHeight - 80) }}>
      <div className="tab-menu-title">{name}</div>
      <button
        role="menuitem"
        className="tab-menu-text"
        onClick={() => {
          onTogglePin();
          onClose();
        }}
      >
        {pinned ? <PinOff size={11} /> : <Pin size={11} />} {pinned ? "Unpin from rail" : "Pin to rail"}
      </button>
      {onDisconnect && (
        <button
          role="menuitem"
          className="tab-menu-text danger"
          onClick={() => {
            onDisconnect();
            onClose();
          }}
        >
          <Power size={11} /> Disconnect
        </button>
      )}
    </div>
  );
}

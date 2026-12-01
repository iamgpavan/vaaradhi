import { useEffect, useRef, useState } from "react";
import { Droplet, House, Monitor, Moon, Plus, Power, Square, Sun } from "lucide-react";
import { applyAppearance, applyTheme, loadAppearance, loadTheme, nextTheme, type Appearance, type Theme } from "./appearance";
import type { SessionClient } from "./session";
import type { Profile } from "./types";
import { EngineIcon } from "./ui";

interface Props {
  open: { profile: Profile; tabs: number; status: SessionClient["status"] }[];
  active: string | "home";
  onHome: () => void;
  onSelect: (profileId: string) => void;
  onNew: () => void;
  onDisconnect: (profileId: string) => void;
}

/** Far-left rail: Home, then one tile per open connection (⌘1–9). */
export function Rail({ open, active, onHome, onSelect, onNew, onDisconnect }: Props) {
  const [menu, setMenu] = useState<{ id: string; name: string; x: number; y: number }>();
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
  const ThemeIcon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;
  const themeName = theme === "light" ? "Light" : theme === "dark" ? "Dark" : "System";
  return (
    <nav className="rail" aria-label="Open connections">
      <div className="rail-drag" data-tauri-drag-region />
      <button className={`rail-btn ${active === "home" ? "active" : ""}`} onClick={onHome} title="Home (⌘0)">
        <House size={17} />
      </button>
      {open.length > 0 && <div className="rail-sep" />}
      <div className="rail-list">
        {open.map(({ profile, tabs, status }, i) => (
          <button
            key={profile.id}
            className={`rail-tile env-${profile.environment} ${active === profile.id ? "active" : ""}`}
            onClick={() => onSelect(profile.id!)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ id: profile.id!, name: profile.name, x: e.clientX, y: e.clientY });
            }}
            title={`${profile.name}${i < 9 ? ` (⌘${i + 1})` : ""}`}
          >
            <EngineIcon engine={profile.engine} size="md" />
            <span className={`rail-status ${status}`} />
            {tabs > 1 && <span className="rail-count">{tabs}</span>}
            <span className="rail-label">{profile.name}</span>
          </button>
        ))}
      </div>
      <button
        className="rail-btn"
        onClick={cycleTheme}
        title={`Theme: ${themeName} (click to change)`}
        aria-label="Change theme"
      >
        <ThemeIcon size={16} />
      </button>
      <button
        className="rail-btn"
        onClick={toggleAppearance}
        title={appearance === "glass" ? "Appearance: Glass (switch to Solid)" : "Appearance: Solid (switch to Glass)"}
        aria-label="Toggle glass appearance"
      >
        {appearance === "glass" ? <Droplet size={16} /> : <Square size={16} />}
      </button>
      <button className="rail-btn" onClick={onNew} title="New connection (⌘N)">
        <Plus size={17} />
      </button>
      {menu && (
        <ConnMenu
          {...menu}
          onDisconnect={() => onDisconnect(menu.id)}
          onClose={() => setMenu(undefined)}
        />
      )}
    </nav>
  );
}

/** Right-click menu on an open connection's tile. */
function ConnMenu({ name, x, y, onDisconnect, onClose }: { name: string; x: number; y: number; onDisconnect: () => void; onClose: () => void }) {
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
        className="tab-menu-text danger"
        onClick={() => {
          onDisconnect();
          onClose();
        }}
      >
        <Power size={11} /> Disconnect
      </button>
    </div>
  );
}

import { House, Plus } from "lucide-react";
import type { SessionClient } from "./session";
import type { Profile } from "./types";
import { EngineIcon } from "./ui";

interface Props {
  open: { profile: Profile; tabs: number; status: SessionClient["status"] }[];
  active: string | "home";
  onHome: () => void;
  onSelect: (profileId: string) => void;
  onNew: () => void;
}

/** Far-left rail: Home, then one tile per open connection (⌘1–9). */
export function Rail({ open, active, onHome, onSelect, onNew }: Props) {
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
            title={`${profile.name}${i < 9 ? ` (⌘${i + 1})` : ""}`}
          >
            <EngineIcon engine={profile.engine} size="md" />
            <span className={`rail-status ${status}`} />
            {tabs > 1 && <span className="rail-count">{tabs}</span>}
            <span className="rail-label">{profile.name}</span>
          </button>
        ))}
      </div>
      <button className="rail-btn" onClick={onNew} title="New connection (⌘N)">
        <Plus size={17} />
      </button>
    </nav>
  );
}

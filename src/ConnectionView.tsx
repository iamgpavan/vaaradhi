import { Power } from "lucide-react";
import type { SessionInfo } from "./api";
import { SqlConnection, type Summary } from "./pg/SqlConnection";
import { SessionTabs } from "./SessionTabs";
import type { SessionClient } from "./session";
import { ENGINES, type Profile } from "./types";
import { EngineIcon, EnvBadge, ReadOnlyTag } from "./ui";
import type { Parking } from "./warm";

interface Props {
  profile: Profile;
  initial: SessionClient;
  visible: boolean;
  makeClient: (info: SessionInfo) => SessionClient;
  onSummary: (s: Summary) => void;
  onDisconnect: () => void;
  parking: Parking;
}

/** One open connection: header + engine-specific body. Owns all its sessions. */
export function ConnectionView({ profile, initial, visible, makeClient, onSummary, onDisconnect, parking }: Props) {
  // Chosen by data model, not engine name: every SQL engine shares the document view.
  const Body = ENGINES[profile.engine].model === "sql" ? SqlConnection : SessionTabs;
  return (
    <div className={`conn-view env-${profile.environment}`} hidden={!visible}>
      <header className="ws-head" data-tauri-drag-region>
        <EngineIcon engine={profile.engine} size="sm" />
        <span className="ws-name">{profile.name}</span>
        <EnvBadge env={profile.environment} />
        <span className="ws-server muted">{initial.info.server}</span>
        {/* The session's flag is what the backend enforces; the profile flag is the user's setting. */}
        {(initial.readOnly || profile.readOnly) && <ReadOnlyTag pill />}
        <span className="spacer" />
        <button className="btn ghost sm" onClick={onDisconnect}>
          <Power size={12} /> Disconnect
        </button>
      </header>
      <Body profileId={profile.id!} initial={initial} visible={visible} makeClient={makeClient} onSummary={onSummary} parking={parking} />
    </div>
  );
}

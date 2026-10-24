import { Lock, Power } from "lucide-react";
import type { SessionInfo } from "./api";
import { PgConnection, type Summary } from "./pg/PgConnection";
import { SessionTabs } from "./SessionTabs";
import type { SessionClient } from "./session";
import type { Profile } from "./types";
import { EngineIcon, EnvBadge } from "./ui";

interface Props {
  profile: Profile;
  initial: SessionClient;
  visible: boolean;
  makeClient: (info: SessionInfo) => SessionClient;
  onSummary: (s: Summary) => void;
  onDisconnect: () => void;
}

/** One open connection: header + engine-specific body. Owns all its sessions. */
export function ConnectionView({ profile, initial, visible, makeClient, onSummary, onDisconnect }: Props) {
  const Body = profile.engine === "postgres" ? PgConnection : SessionTabs;
  return (
    <div className={`conn-view env-${profile.environment}`} hidden={!visible}>
      <header className="ws-head" data-tauri-drag-region>
        <EngineIcon engine={profile.engine} size="sm" />
        <span className="ws-name">{profile.name}</span>
        <EnvBadge env={profile.environment} />
        <span className="ws-server muted">{initial.info.server}</span>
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
      <Body profileId={profile.id!} initial={initial} visible={visible} makeClient={makeClient} onSummary={onSummary} />
    </div>
  );
}

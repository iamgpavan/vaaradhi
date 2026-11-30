import { lazy, Suspense } from "react";
import { Power } from "lucide-react";
import type { SessionInfo } from "./api";
import type { Summary } from "./pg/SqlConnection";
import type { SessionClient } from "./session";
import { ENGINES, type Profile } from "./types";
import { EngineIcon, EnvBadge, Loading, ReadOnlyTag } from "./ui";
import type { Parking } from "./warm";

// Each data model's view (and everything under it: grids, editors, the Redis
// and Mongo workspaces) is its own chunk, loaded when a connection first needs it.
const SqlConnection = lazy(() => import("./pg/SqlConnection").then((m) => ({ default: m.SqlConnection })));
const SessionTabs = lazy(() => import("./SessionTabs").then((m) => ({ default: m.SessionTabs })));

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
      <Suspense fallback={<Loading label="Opening…" />}>
        <Body profileId={profile.id!} initial={initial} visible={visible} makeClient={makeClient} onSummary={onSummary} parking={parking} />
      </Suspense>
    </div>
  );
}

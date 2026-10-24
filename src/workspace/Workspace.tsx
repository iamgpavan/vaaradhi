import { useState } from "react";
import { Loader2, Lock, Power, RotateCcw } from "lucide-react";
import { ErrorBoundary } from "../ErrorBoundary";
import type { SessionClient } from "../session";
import type { Profile } from "../types";
import { EngineIcon, EnvBadge } from "../ui";
import { DatabasePicker } from "./DatabasePicker";
import { MongoWorkspace } from "./MongoWorkspace";
import { PgWorkspace } from "./PgWorkspace";
import { RedisWorkspace } from "./RedisWorkspace";

interface Props {
  profile: Profile;
  client: SessionClient;
  onDisconnect: () => void;
}

export function Workspace({ profile, client, onDisconnect }: Props) {
  const [database, setDatabase] = useState(client.database);
  // Remount the engine view on switch so trees, keys and results reload.
  const viewKey = `${client.profileId}:${database ?? ""}`;

  return (
    <div className={`workspace env-${profile.environment}`}>
      <header className="ws-head" data-tauri-drag-region>
        <EngineIcon engine={profile.engine} size="sm" />
        <span className="ws-name">{profile.name}</span>
        <EnvBadge env={profile.environment} />
        {client.engine !== "mongo" && (
          <DatabasePicker
            client={client}
            current={database}
            onSwitched={(db) => {
              client.database = db;
              setDatabase(db);
            }}
          />
        )}
        <span className="ws-server muted">{client.info.server}</span>
        {client.readOnly && (
          <span className="ro-pill">
            <Lock size={11} /> Read-only
          </span>
        )}
        <span className="spacer" />
        {client.status === "reconnecting" && (
          <span className="conn-state warn">
            <Loader2 size={12} className="spin" /> Reconnecting…
          </span>
        )}
        {client.status === "lost" && (
          <button className="conn-state danger" onClick={() => client.reconnect().catch(() => {})}>
            <RotateCcw size={12} /> Connection lost · Retry
          </button>
        )}
        <button className="btn ghost sm" onClick={onDisconnect}>
          <Power size={12} /> Disconnect
        </button>
      </header>
      <ErrorBoundary scope="this connection" resetKey={viewKey}>
        {client.engine === "postgres" && <PgWorkspace key={viewKey} client={client} />}
        {client.engine === "redis" && <RedisWorkspace key={viewKey} client={client} />}
        {client.engine === "mongo" && <MongoWorkspace key={viewKey} client={client} />}
      </ErrorBoundary>
    </div>
  );
}

import { useState } from "react";
import { Loader2, RotateCcw } from "lucide-react";
import { ErrorBoundary } from "../ErrorBoundary";
import type { SessionClient } from "../session";
import { DatabasePicker } from "./DatabasePicker";
import { MongoWorkspace } from "./MongoWorkspace";
import { PgWorkspace } from "./PgWorkspace";
import { RedisWorkspace } from "./RedisWorkspace";

interface Props {
  client: SessionClient;
  /** Only the visible tab handles global shortcuts. */
  active: boolean;
  onOpenInNewTab: (database: string) => void;
}

export function Workspace({ client, active, onOpenInNewTab }: Props) {
  const [database, setDatabase] = useState(client.database);
  // Remount the engine view on switch so trees, keys and results reload.
  const viewKey = `${client.profileId}:${database ?? ""}`;

  const picker =
    client.engine !== "mongo" ? (
      <DatabasePicker
        client={client}
        current={database}
        active={active}
        onSwitched={(db) => {
          client.setDatabase(db);
          setDatabase(db);
        }}
        onOpenInNewTab={onOpenInNewTab}
      />
    ) : null;

  return (
    <div className="workspace">
      {client.status !== "ok" && (
        <div className={`conn-banner ${client.status}`}>
          {client.status === "reconnecting" ? (
            <>
              <Loader2 size={12} className="spin" /> Reconnecting…
            </>
          ) : (
            <>
              Connection lost
              <button className="btn sm" onClick={() => client.reconnect().catch(() => {})}>
                <RotateCcw size={12} /> Retry
              </button>
            </>
          )}
        </div>
      )}
      <ErrorBoundary scope="this tab" resetKey={viewKey}>
        {client.engine === "postgres" && <PgWorkspace key={viewKey} client={client} active={active} header={picker} />}
        {client.engine === "redis" && <RedisWorkspace key={viewKey} client={client} header={picker} />}
        {client.engine === "mongo" && <MongoWorkspace key={viewKey} client={client} />}
      </ErrorBoundary>
    </div>
  );
}

import { lazy, Suspense, useState } from "react";
import { Loader2, RotateCcw } from "lucide-react";
import { ErrorBoundary } from "../ErrorBoundary";
import type { SessionClient } from "../session";
import { ENGINES } from "../types";
import { DatabasePicker } from "./DatabasePicker";
import { Loading } from "../ui";

// Only the engine a connection uses gets loaded.
const RedisWorkspace = lazy(() => import("./RedisWorkspace").then((m) => ({ default: m.RedisWorkspace })));
const MongoWorkspace = lazy(() => import("./MongoWorkspace").then((m) => ({ default: m.MongoWorkspace })));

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

  const { model, databases } = ENGINES[client.engine];
  // Chosen by data model, not engine name (SQL engines use SqlConnection instead).
  const View = model === "keyvalue" ? RedisWorkspace : MongoWorkspace;
  const picker =
    databases ? (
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
        <Suspense fallback={<Loading label="Loading…" />}>
          <View key={viewKey} client={client} header={picker} active={active} />
        </Suspense>
      </ErrorBoundary>
    </div>
  );
}

import { lazy, memo, Suspense, useCallback, useMemo } from "react";
import { ErrorBoundary } from "../ErrorBoundary";
import type { SessionClient } from "../session";
import type { ColorChoice, TabColor } from "../tabColors";
import type { DbEntry } from "../workspace/DatabasePicker";
import { OverviewDoc } from "./OverviewDoc";
import { QueryDoc, type QueryTarget } from "./QueryDoc";
import { TableDoc, type TableState } from "./TableDoc";

// The diagram pulls in its layout engine; load it on first use.
const DiagramDoc = lazy(() => import("./diagram/DiagramDoc"));

export type Doc = (
  | { id: string; db: string; kind: "query"; title: string; sql: string }
  | { id: string; db: string; kind: "table"; schema: string; table: string; view?: TableState }
  | { id: string; db: string; kind: "overview" }
  | { id: string; db: string; kind: "diagram" }
) & {
  /** Hand-picked color for a non-table tab (memory only; table colors are saved per table). */
  color?: ColorChoice;
};

/** Stable callbacks from the connection (see `useStable`). */
export interface DocActions {
  setSql: (id: string, sql: string) => void;
  setView: (id: string, view: TableState) => void;
  setDirty: (id: string, dirty: boolean) => void;
  rebind: (id: string, name: string) => void;
  newQueryOn: (name: string) => void;
  openTable: (db: string, schema: string, table: string) => void;
  schemaChanged: (db: string) => void;
}

interface Props {
  doc: Doc;
  client?: SessionClient;
  /** Revision of the mutable client (status, read-only, …), so memo sees its changes. */
  clientRev: string;
  hidden: boolean;
  active: boolean;
  label: string;
  color?: TabColor;
  /** Query tabs: what the Run on picker switches between. */
  targetKind?: "database" | "schema";
  baseClient?: SessionClient;
  list?: () => Promise<DbEntry[]>;
  actions: DocActions;
}

/**
 * One tab's body. Memoized: typing in one query tab re-renders only that tab,
 * not the sidebar or the other tabs' grids.
 */
export const DocView = memo(function DocView({ doc: d, client, hidden, active, label, color, targetKind, baseClient, list, actions }: Props) {
  const onSql = useCallback((sql: string) => actions.setSql(d.id, sql), [actions, d.id]);
  const onView = useCallback((view: TableState) => actions.setView(d.id, view), [actions, d.id]);
  const onDirty = useCallback((dirty: boolean) => actions.setDirty(d.id, dirty), [actions, d.id]);
  const onSchemaChanged = useCallback(() => actions.schemaChanged(d.db), [actions, d.db]);
  const onOpenTable = useCallback((schema: string, table: string) => actions.openTable(d.db, schema, table), [actions, d.db]);
  const target = useMemo<QueryTarget | undefined>(
    () =>
      targetKind && client
        ? {
            label,
            kind: targetKind,
            color,
            baseClient: baseClient ?? client,
            list,
            onPick: (name) => actions.rebind(d.id, name),
            onOpenInNewTab: (name) => actions.newQueryOn(name),
          }
        : undefined,
    [targetKind, client, label, color, baseClient, list, actions, d.id],
  );

  return (
    <div className="tab-body" hidden={hidden}>
      {!client ? (
        <div className="result-empty muted">Connecting to {label}…</div>
      ) : (
        <ErrorBoundary scope="this tab">
          {d.kind === "table" ? (
            <TableDoc client={client} schema={d.schema} table={d.table} state={d.view} onStateChange={onView} active={active} onDirtyChange={onDirty} />
          ) : d.kind === "overview" ? (
            <OverviewDoc client={client} />
          ) : d.kind === "diagram" ? (
            <Suspense fallback={<div className="result-empty muted">Loading diagram…</div>}>
              <DiagramDoc client={client} onOpenTable={onOpenTable} />
            </Suspense>
          ) : (
            <QueryDoc client={client} active={active} sql={d.sql} onSqlChange={onSql} onSchemaChanged={onSchemaChanged} target={target} />
          )}
        </ErrorBoundary>
      )}
    </div>
  );
});

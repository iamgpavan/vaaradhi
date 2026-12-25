export type Engine = "postgres" | "mysql" | "sqlite" | "redis" | "mongo";
export type Environment = "local" | "dev" | "uat" | "stage" | "prod";
export type TlsMode = "disable" | "require" | "verify-full";

export type SshAuth =
  | { method: "agent" }
  | { method: "password" }
  | { method: "key"; path: string };

export interface SshConfig {
  host: string;
  port: number;
  username: string;
  auth: SshAuth;
}

export interface Profile {
  id?: string;
  name: string;
  engine: Engine;
  environment: Environment;
  host: string;
  port: number;
  database?: string;
  username?: string;
  tls: TlsMode;
  /** PEM file with the only CAs trusted for this server (`verify-full` only). */
  caFile?: string;
  readOnly: boolean;
  ssh?: SshConfig;
  group?: string;
  favorite?: boolean;
  /** Kept in the left rail even when not connected. */
  pinned?: boolean;
  /** Database file (SQLite). */
  path?: string;
}

/** Write-only. The backend never returns secrets. */
export interface SecretsInput {
  dbPassword?: string;
  sshPassword?: string;
  sshKeyPassphrase?: string;
}

export type DataModel = "sql" | "keyvalue" | "document";

/**
 * What each engine supports. The UI is driven by these capabilities, never by
 * engine names, so adding an engine means adding a row here plus a backend driver.
 */
export interface EngineInfo {
  label: string;
  model: DataModel;
  defaultPort: number;
  /** Network server (host/port/TLS/SSH) vs. local file. */
  network: boolean;
  /** Several databases per server, switched with the picker. */
  databases: boolean;
  /**
   * Schemas are separate default databases (MySQL): a query tab can run on its
   * own session opened with that schema as the default, picked in the tab.
   */
  schemaScopedQuery?: boolean;
  /** Schema search order for unqualified names can be shown and set per session (`searchPath` ops). */
  searchPath?: boolean;
  /** Supports the `overview` op (server and database snapshot tab). */
  overview?: boolean;
  /** Supports the `schemaGraph` op (ER diagram tab). */
  diagram?: boolean;
  /** Opt-in live views (stream tail, Pub/Sub, key watch) via `live_start`. */
  live?: boolean;
  /**
   * One backend session serves every tab (the client is not bound to a database),
   * so new tabs reuse it instead of opening another.
   */
  sharedSession?: boolean;
  /** EXPLAIN syntax for the query tab. */
  explain?: { plain: string; analyze?: string };
  /** Connection form hints for the database and user fields. */
  form: { databaseLabel?: string; databasePlaceholder: string; numericDatabase?: boolean; userPlaceholder?: string };
  /** Display form of a database name, e.g. Redis index 0 -> "db0". */
  databaseName?: (name: string) => string;
}

export const ENGINES: Record<Engine, EngineInfo> = {
  postgres: {
    label: "PostgreSQL", model: "sql", defaultPort: 5432, network: true, databases: true, searchPath: true, overview: true, diagram: true,
    explain: { plain: "EXPLAIN ", analyze: "EXPLAIN (ANALYZE, BUFFERS) " },
    form: { databasePlaceholder: "postgres" },
  },
  mysql: {
    label: "MySQL", model: "sql", defaultPort: 3306, network: true, databases: false, schemaScopedQuery: true, overview: true, diagram: true,
    explain: { plain: "EXPLAIN ", analyze: "EXPLAIN ANALYZE " },
    form: { databasePlaceholder: "optional" },
  },
  sqlite: {
    label: "SQLite", model: "sql", defaultPort: 0, network: false, databases: false, overview: true, diagram: true,
    explain: { plain: "EXPLAIN QUERY PLAN " },
    form: { databasePlaceholder: "optional" },
  },
  redis: {
    label: "Redis", model: "keyvalue", defaultPort: 6379, network: true, databases: true, live: true,
    form: { databaseLabel: "DB index", databasePlaceholder: "0", numericDatabase: true, userPlaceholder: "default" },
    databaseName: (n) => `db${n}`,
  },
  mongo: {
    label: "MongoDB", model: "document", defaultPort: 27017, network: true, databases: false, sharedSession: true, overview: true, diagram: true,
    form: { databasePlaceholder: "admin" },
  },
};

/** How a database is shown in tabs and pickers. */
export const databaseLabel = (engine: Engine, name: string) => ENGINES[engine].databaseName?.(name) ?? name;

export const DEFAULT_PORT = Object.fromEntries(Object.entries(ENGINES).map(([k, v]) => [k, v.defaultPort])) as Record<Engine, number>;
export const ENGINE_LABEL = Object.fromEntries(Object.entries(ENGINES).map(([k, v]) => [k, v.label])) as Record<Engine, string>;

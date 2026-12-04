import { invoke, type Channel } from "@tauri-apps/api/core";
import type { Engine, Profile, SecretsInput } from "./types";

export interface ProbeResult {
  server: string;
  latencyMs: number;
  viaSsh: boolean;
  tls: boolean;
}

export interface ApiError {
  code: string;
  message: string;
  host?: string;
  port?: number;
  fingerprint?: string;
  /** host_key_changed: the fingerprint recorded earlier. */
  oldFingerprint?: string;
  /** host_key_changed: where the old key was recorded. */
  source?: "ssh" | "app";
}

export interface SessionInfo {
  sessionId: string;
  engine: Engine;
  server: string;
  database?: string | null;
  readOnly: boolean;
  /** Production profile: read-only unless writes are unlocked for this session. */
  prod?: boolean;
  /** Milliseconds until an unlocked production session relocks. */
  writeMsLeft?: number | null;
}

export interface TreeNode {
  name: string;
  kind: string;
  detail?: string;
  leaf: boolean;
  /** Planner's row estimate (tables only; may be stale). */
  rows?: number;
}

export interface ResultSet {
  columns: string[];
  rows: (string | null)[][];
  rowCount: number;
  truncated: boolean;
  affected: number | null;
  elapsedMs: number;
}

export type ExportFormat = "csv" | "json";

/** Read-only export requests: every row, no 1000-row cap. */
export type ExportOp =
  | { op: "exportQuery"; text: string; params?: { name: string; value: string | null }[] }
  | { op: "exportTable"; schema: string; table: string; filters?: unknown[]; any?: boolean; raw?: string | null; sort?: unknown[] }
  | { op: "exportFind"; db: string; collection: string; filter: string; sort: string };

export interface UpdateCheck {
  current: string;
  available: { version: string; url: string; upgradeCommand: string } | null;
}

export interface ExportProgress {
  rows: number;
  bytes: number;
  truncated: boolean;
}

export interface Exported extends ExportProgress {
  path: string;
}

export type Op =
  | { op: "browse"; path: string[] }
  | { op: "query"; text: string; confirmed?: boolean; maxRows?: number; params?: { name: string; value: string | null }[] }
  | { op: "preview"; schema: string; table: string }
  | { op: "scan"; pattern: string; cursor: string; kind?: string }
  | { op: "redisInfo"; all?: boolean }
  | { op: "redisSlowlog" }
  | { op: "redisSlowlogConfig" }
  | { op: "aggregate"; db: string; collection: string; pipeline: string; limit: number }
  | { op: "sampleSchema"; db: string; collection: string }
  | { op: "indexes"; db: string; collection: string }
  | { op: "getKey"; key: string }
  | { op: "keyPage"; key: string; kind: string; cursor: string }
  | { op: "find"; db: string; collection: string; filter: string; sort: string; limit: number; skip?: number }
  | { op: "databases" }
  | { op: "useDatabase"; name: string }
  | { op: "cancel" }
  | { op: "killOperation"; id: string; terminate?: boolean }
  | {
      op: "tableRows";
      schema: string;
      table: string;
      filters: { column: string; op: string; value?: string; values?: string[] }[];
      any: boolean;
      raw?: string;
      sort: { column: string; desc: boolean }[];
      limit: number;
      offset: number;
    }
  | { op: "tableStructure"; schema: string; table: string }
  | { op: "overview" }
  | { op: "schemaGraph"; schema: string }
  | { op: "completions" }
  | { op: "applyEdits"; schema: string; table: string; edits: import("./grid/edits").Edit[] }
  | { op: "applyEdits"; db: string; collection: string; edits: import("./mongo/edits").MongoEdit[] }
  | ({ op: "redisEdit"; key: string; action: string } & Record<string, unknown>)
  | { op: "searchPath" }
  | { op: "setSearchPath"; schemas: string[] };

/** What a live view follows (Redis). Mirrors `LiveSpec` in `redis_live.rs`. */
export type LiveSpec =
  | { kind: "stream"; key: string; from?: string }
  | { kind: "pubSub"; channels: string[]; patterns: string[] }
  | { kind: "watch"; key: string };

/** "push" = keyspace notifications, "poll" = re-read every 2 s. */
export type LiveMode = "stream" | "pubsub" | "push" | "poll";

export interface LiveMsg {
  /** Receive time, Unix ms. */
  at: number;
  /** Stream entry id. */
  id?: string;
  channel?: string;
  pattern?: string;
  /** Key watch: what happened (set, hset, del, expired, changed, deleted…). */
  event?: string;
  /** Pub/Sub: message text. Stream: flat [field, value, …]. Watch: null. */
  payload: unknown;
}

export type LiveEvent =
  | { type: "started"; mode: LiveMode; from?: string }
  | { type: "batch"; messages: LiveMsg[]; dropped: number }
  | { type: "error"; message: string };

export interface HistoryEntry {
  id: string;
  profileId: string;
  database: string | null;
  sql: string;
  at: number;
  elapsedMs: number;
  ok: boolean;
  rows: number | null;
  error: string | null;
  ephemeral: boolean;
}

export interface SavedQuery {
  id: string;
  profileId: string | null;
  name: string;
  sql: string;
  /** Folder in the Saved panel; null = top level. */
  folder?: string | null;
  updatedAt: number;
}

export function asApiError(e: unknown): ApiError {
  if (e && typeof e === "object" && "code" in e && "message" in e) return e as ApiError;
  return { code: "unknown", message: String(e) };
}

export const api = {
  /** Save bytes to ~/Downloads (svg, png, csv, json, md); returns the saved path. */
  exportFile: (name: string, bytes: Uint8Array) => invoke<string>("export_file", bytes, { headers: { "x-file-name": name } }),
  /** Stream a whole result into a new file in Downloads; Touch ID first for production. */
  exportRows: (sessionId: string, op: ExportOp, format: ExportFormat, name: string, onProgress: Channel<ExportProgress>) =>
    invoke<Exported>("export_rows", { sessionId, op, format, name, onProgress }),
  /** Hand an import file's bytes to the backend; returns an id for `importRows`. */
  importStage: (bytes: Uint8Array) => invoke<string>("import_stage", bytes),
  /** Write a staged file into a table or collection (writable sessions only). */
  importRows: (sessionId: string, staged: string, op: Record<string, unknown>, spec: Record<string, unknown>, onProgress: Channel<{ rows: number }>) =>
    invoke<{ inserted: number; error?: string }>("import_rows", { sessionId, staged, op, spec, onProgress }),
  appVersion: () => invoke<string>("app_version"),
  /** Newest release, from GitHub. Call only when the user turned checks on or asked. */
  checkUpdate: () => invoke<UpdateCheck>("check_update"),
  openRelease: (url: string) => invoke<void>("open_release", { url }),
  /** Whether this system can show the owner check production connections need. */
  platformInfo: () => invoke<{ os: string; authAvailable: boolean }>("platform_info"),
  listProfiles: () => invoke<Profile[]>("list_profiles"),
  saveProfile: (profile: Profile, secrets?: SecretsInput) =>
    invoke<Profile>("save_profile", { profile, secrets }),
  deleteProfile: (id: string) => invoke<void>("delete_profile", { id }),
  testConnection: (profile: Profile, secrets?: SecretsInput) =>
    invoke<ProbeResult>("test_connection", { profile, secrets }),
  trustHostKey: (host: string, port: number, fingerprint: string) =>
    invoke<void>("trust_host_key", { host, port, fingerprint }),
  openSession: (id: string, database?: string) => invoke<SessionInfo>("open_session", { id, database }),
  call: <T>(sessionId: string, op: Op) => invoke<T>("session_call", { sessionId, op }),
  closeSession: (sessionId: string) => invoke<void>("close_session", { sessionId }),
  /** Close every session of a profile (Disconnect), including any the UI lost track of. */
  closeProfileSessions: (profileId: string) => invoke<number>("close_profile_sessions", { profileId }),
  /** Touch ID, then a writable session replacing `sessionId` for 15 minutes. */
  unlockWrites: (sessionId: string, database?: string) => invoke<SessionInfo>("unlock_writes", { sessionId, database }),
  liveStart: (sessionId: string, database: string | undefined, spec: LiveSpec, onEvent: Channel<LiveEvent>) =>
    invoke<string>("live_start", { sessionId, database: database ?? null, spec, onEvent }),
  liveStop: (id: string) => invoke<void>("live_stop", { id }),
  historyAdd: (entry: Omit<HistoryEntry, "id" | "at" | "ephemeral">) => invoke<HistoryEntry>("history_add", { entry }),
  historyList: (profileId: string, search?: string) => invoke<HistoryEntry[]>("history_list", { profileId, search: search || null, limit: 200 }),
  historyClear: (profileId: string) => invoke<void>("history_clear", { profileId }),
  savedList: (profileId: string) => invoke<SavedQuery[]>("saved_list", { profileId }),
  savedUpsert: (query: Partial<SavedQuery> & { name: string; sql: string; profileId: string | null }) =>
    invoke<SavedQuery>("saved_upsert", { query: { ...query, id: query.id ?? crypto.randomUUID() } }),
  savedDelete: (id: string) => invoke<void>("saved_delete", { id }),
};

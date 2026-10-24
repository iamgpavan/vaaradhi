import { invoke } from "@tauri-apps/api/core";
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
}

export interface SessionInfo {
  sessionId: string;
  engine: Engine;
  server: string;
  database?: string | null;
  readOnly: boolean;
}

export interface TreeNode {
  name: string;
  kind: string;
  detail?: string;
  leaf: boolean;
}

export interface ResultSet {
  columns: string[];
  rows: (string | null)[][];
  rowCount: number;
  truncated: boolean;
  affected: number | null;
  elapsedMs: number;
}

export type Op =
  | { op: "browse"; path: string[] }
  | { op: "query"; text: string }
  | { op: "preview"; schema: string; table: string }
  | { op: "scan"; pattern: string; cursor: string }
  | { op: "getKey"; key: string }
  | { op: "find"; db: string; collection: string; filter: string; sort: string; limit: number }
  | { op: "databases" }
  | { op: "useDatabase"; name: string }
  | { op: "cancel" }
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
  | { op: "tableStructure"; schema: string; table: string };

export function asApiError(e: unknown): ApiError {
  if (e && typeof e === "object" && "code" in e && "message" in e) return e as ApiError;
  return { code: "unknown", message: String(e) };
}

export const api = {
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
};

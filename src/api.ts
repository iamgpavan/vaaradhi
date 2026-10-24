import { invoke } from "@tauri-apps/api/core";
import type { Profile, SecretsInput } from "./types";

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
};

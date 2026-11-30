import { useState } from "react";
import { api, asApiError, type ApiError, type ProbeResult } from "./api";
import type { Profile, SecretsInput } from "./types";

export type ConnectionTestState =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "ok"; result: ProbeResult }
  | { kind: "error"; error: ApiError };

export function useConnectionTest() {
  const [state, setState] = useState<ConnectionTestState>({ kind: "idle" });

  const run = async (profile: Profile, secrets?: SecretsInput) => {
    setState({ kind: "running" });
    try {
      setState({ kind: "ok", result: await api.testConnection(profile, secrets) });
    } catch (e) {
      setState({ kind: "error", error: asApiError(e) });
    }
  };

  return { state, run, reset: () => setState({ kind: "idle" }) };
}

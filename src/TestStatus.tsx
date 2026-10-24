import { useState } from "react";
import { CheckCircle2, Loader2, ShieldAlert, XCircle } from "lucide-react";
import { api, asApiError, type ApiError, type ProbeResult } from "./api";
import type { Profile, SecretsInput } from "./types";

type State =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "ok"; result: ProbeResult }
  | { kind: "error"; error: ApiError };

export function useConnectionTest() {
  const [state, setState] = useState<State>({ kind: "idle" });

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

export function TestStatus({
  state,
  onRetry,
}: {
  state: ReturnType<typeof useConnectionTest>["state"];
  onRetry: () => void;
}) {
  const [trusting, setTrusting] = useState(false);

  if (state.kind === "idle") return null;
  if (state.kind === "running")
    return (
      <div className="status running">
        <Loader2 size={15} className="spin" /> Connecting…
      </div>
    );
  if (state.kind === "ok") {
    const r = state.result;
    return (
      <div className="status ok">
        <CheckCircle2 size={15} />
        <span>
          Connected to <b>{r.server}</b>
        </span>
        <span className="status-meta">
          {r.latencyMs} ms{r.viaSsh && " · SSH"}{r.tls && " · TLS"}
        </span>
      </div>
    );
  }

  const e = state.error;
  if (e.code === "unknown_host_key" && e.host && e.port && e.fingerprint) {
    const { host, port, fingerprint } = e;
    return (
      <div className="status hostkey">
        <div className="hostkey-head">
          <ShieldAlert size={16} />
          <b>First connection to {host}:{port}</b>
        </div>
        <p>Verify this fingerprint with your server administrator before trusting it.</p>
        <code className="fingerprint">{fingerprint}</code>
        <div className="hostkey-actions">
          <button
            type="button"
            className="btn primary sm"
            disabled={trusting}
            onClick={async () => {
              setTrusting(true);
              try {
                await api.trustHostKey(host, port, fingerprint);
                onRetry();
              } finally {
                setTrusting(false);
              }
            }}
          >
            Trust and connect
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className={`status error ${e.code === "host_key_changed" ? "critical" : ""}`}>
      <XCircle size={15} />
      <span>{e.message}</span>
    </div>
  );
}

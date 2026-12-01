import { useEffect, useState } from "react";
import { CheckCircle2, Loader2, ShieldAlert, XCircle } from "lucide-react";
import { api, asApiError } from "./api";
import type { ConnectionTestState } from "./useConnectionTest";

export function TestStatus({
  state,
  onRetry,
}: {
  state: ConnectionTestState;
  onRetry: () => void;
}) {
  const [trusting, setTrusting] = useState(false);
  const [verified, setVerified] = useState(false);
  const [trustError, setTrustError] = useState<string | null>(null);
  // A confirmation is for one specific key: reset it when the key shown changes.
  const shownKey = state.kind === "error" ? state.error.fingerprint : undefined;
  useEffect(() => {
    setVerified(false);
    setTrustError(null);
  }, [shownKey]);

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

  const trust = async (host: string, port: number, fingerprint: string) => {
    setTrusting(true);
    setTrustError(null);
    try {
      await api.trustHostKey(host, port, fingerprint);
      setVerified(false);
      onRetry();
    } catch (err) {
      setTrustError(asApiError(err).message);
    } finally {
      setTrusting(false);
    }
  };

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
        {trustError && <span className="hostkey-error">{trustError}</span>}
        <div className="hostkey-actions">
          <button
            type="button"
            className="btn primary sm"
            disabled={trusting}
            onClick={() => trust(host, port, fingerprint)}
          >
            Trust and connect
          </button>
        </div>
      </div>
    );
  }
  if (
    e.code === "host_key_changed" &&
    e.host &&
    e.port &&
    e.fingerprint &&
    e.oldFingerprint
  ) {
    const { host, port, fingerprint, oldFingerprint } = e;
    const where = e.source === "ssh" ? "your ~/.ssh/known_hosts" : "Vaaradhi";
    return (
      <div className="status hostkey critical" role="alert">
        <div className="hostkey-head">
          <ShieldAlert size={16} />
          <b>SSH host key for {host}:{port} has CHANGED</b>
        </div>
        <p>
          This happens when a server is rebuilt or its address now points to another machine, but it
          is also exactly what a man-in-the-middle attack looks like. Confirm the new fingerprint
          with your server administrator before replacing the key.
        </p>
        <span className="hostkey-label">Previously trusted (saved in {where})</span>
        <code className="fingerprint">{oldFingerprint}</code>
        <span className="hostkey-label">Server now presents</span>
        <code className="fingerprint">{fingerprint}</code>
        <label className="hostkey-confirm">
          <input
            type="checkbox"
            checked={verified}
            onChange={(ev) => setVerified(ev.target.checked)}
          />
          I verified the new fingerprint with the server administrator
        </label>
        {trustError && <span className="hostkey-error">{trustError}</span>}
        <div className="hostkey-actions">
          <span className="hostkey-note">Your ~/.ssh/known_hosts is not modified.</span>
          <button
            type="button"
            className="btn danger-solid sm"
            disabled={!verified || trusting}
            onClick={() => trust(host, port, fingerprint)}
          >
            Replace key and connect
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

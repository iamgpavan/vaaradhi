import { useEffect, useRef, useState } from "react";
import { KeyRound, Loader2, Lock, LockOpen, Network, Pencil, Plug, Power, ShieldCheck, ShieldOff } from "lucide-react";
import { api, asApiError, type ApiError, type SessionInfo } from "./api";
import { TestStatus } from "./TestStatus";
import { useConnectionTest } from "./useConnectionTest";
import { EngineIcon, EnvBadge } from "./ui";
import { ENGINE_LABEL, type Profile } from "./types";
import { isMongoUri } from "./mongoUri";
import { platform } from "./platform";
import { useAuthAvailable } from "./useAuthAvailable";

const TLS_LABEL = { "verify-full": "Verified", require: "Encrypted, unverified", disable: "Off" } as const;
const SSH_AUTH_LABEL = { agent: "SSH agent", key: "Key file", password: "Password" } as const;

interface Props {
  profile: Profile;
  onEdit: () => void;
  onConnected: (s: SessionInfo) => void;
  /** Connect right away (double-click / Enter in the list); `onAutoConnect` acknowledges it. */
  autoConnect?: boolean;
  onAutoConnect?: () => void;
}

/**
 * Profiles with a connect in flight. Module level, so it also covers a Detail that was remounted
 * (selection changed and came back) while the first request is still running.
 */
const inFlight = new Set<string>();

export function Detail({ profile: p, onEdit, onConnected, autoConnect, onAutoConnect }: Props) {
  const test = useConnectionTest();
  const runTest = () => test.run(p);
  const [connecting, setConnecting] = useState(() => !!p.id && inFlight.has(p.id));
  const [connectError, setConnectError] = useState<ApiError>();
  // Production needs the owner check; without one the backend refuses, so say why up front.
  const prodBlocked = useAuthAvailable(p.environment === "prod") === false;

  const connect = async () => {
    // One session per request: repeated Enter, double-clicks or Connect presses while connecting are ignored.
    if (!p.id || inFlight.has(p.id)) return;
    const id = p.id;
    inFlight.add(id);
    setConnecting(true);
    setConnectError(undefined);
    test.reset();
    try {
      onConnected(await api.openSession(p.id));
    } catch (e) {
      setConnectError(asApiError(e));
    } finally {
      inFlight.delete(id);
      setConnecting(false);
    }
  };

  // One request → one connect, even when StrictMode runs the effect twice.
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!autoConnect) {
      autoStarted.current = false;
      return;
    }
    if (autoStarted.current) return;
    autoStarted.current = true;
    onAutoConnect?.();
    connect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoConnect]);

  return (
    <div className="detail">
      <header className="detail-head">
        <EngineIcon engine={p.engine} size="lg" />
        <div className="detail-title">
          <h1>{p.name}</h1>
          <div className="detail-sub">
            <EnvBadge env={p.environment} />
            <span className="muted">{ENGINE_LABEL[p.engine]}</span>
          </div>
        </div>
        <span className="spacer" />
        <button className="btn" onClick={onEdit}>
          <Pencil size={13} /> Edit
        </button>
        <button className="btn" onClick={runTest} disabled={test.state.kind === "running"}>
          <Plug size={13} /> Test
        </button>
        <button className={`btn primary ${connecting ? "busy" : ""}`} onClick={connect} disabled={connecting || prodBlocked}>
          {connecting ? <Loader2 size={13} className="spin" /> : <Power size={13} />} {connecting ? "Connecting…" : "Connect"}
        </button>
      </header>

      {prodBlocked && (
        <p className="muted prod-blocked">
          <Lock size={13} aria-hidden /> Production connections need {platform.authName}, which is not available on this system.
        </p>
      )}
      {connectError ? (
        <TestStatus state={{ kind: "error", error: connectError }} onRetry={connect} />
      ) : (
        <TestStatus state={test.state} onRetry={runTest} />
      )}

      <div className="facts">
        {p.path ? (
          <Fact icon={<Plug size={14} />} label="File" value={p.path} mono />
        ) : (
          <Fact icon={<Plug size={14} />} label="Server" value={p.engine === "mongo" && isMongoUri(p.host) ? p.host : `${p.host}:${p.port}`} mono />
        )}
        {p.database && <Fact label="Database" value={p.database} mono />}
        {p.username && <Fact label="User" value={p.username} mono />}
        <Fact
          icon={p.tls === "disable" ? <ShieldOff size={14} /> : <ShieldCheck size={14} />}
          label="TLS"
          value={TLS_LABEL[p.tls]}
          tone={p.tls === "disable" ? "warn" : undefined}
        />
        <Fact
          icon={p.readOnly ? <Lock size={14} /> : <LockOpen size={14} />}
          label="Access"
          value={p.readOnly ? "Read-only" : "Read & write"}
        />
        {p.ssh && (
          <>
            <Fact icon={<Network size={14} />} label="SSH tunnel" value={`${p.ssh.host}:${p.ssh.port}`} mono />
            <Fact icon={<KeyRound size={14} />} label="SSH auth" value={`${SSH_AUTH_LABEL[p.ssh.auth.method]} · ${p.ssh.username}`} />
          </>
        )}
      </div>

    </div>
  );
}

function Fact({ icon, label, value, mono, tone }: { icon?: React.ReactNode; label: string; value: string; mono?: boolean; tone?: "warn" }) {
  return (
    <div className={`fact ${tone ?? ""}`}>
      <span className="fact-label">
        {icon}
        {label}
      </span>
      <span className={`fact-value ${mono ? "mono" : ""}`}>{value}</span>
    </div>
  );
}

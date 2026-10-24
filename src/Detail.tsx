import { KeyRound, Lock, LockOpen, Network, Pencil, Plug, ShieldCheck, ShieldOff } from "lucide-react";
import { TestStatus, useConnectionTest } from "./TestStatus";
import { EngineIcon, EnvBadge } from "./ui";
import { ENGINE_LABEL, type Profile } from "./types";

const TLS_LABEL = { "verify-full": "Verified", require: "Encrypted, unverified", disable: "Off" } as const;
const SSH_AUTH_LABEL = { agent: "SSH agent", key: "Key file", password: "Password" } as const;

export function Detail({ profile: p, onEdit }: { profile: Profile; onEdit: () => void }) {
  const test = useConnectionTest();
  const runTest = () => test.run(p);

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
        <button className="btn primary" onClick={runTest} disabled={test.state.kind === "running"}>
          <Plug size={13} /> Test connection
        </button>
      </header>

      <TestStatus state={test.state} onRetry={runTest} />

      <div className="facts">
        <Fact icon={<Plug size={14} />} label="Server" value={`${p.host}:${p.port}`} mono />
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

      <div className="coming">
        <p className="muted">Schema browser and query editor are next on the roadmap.</p>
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

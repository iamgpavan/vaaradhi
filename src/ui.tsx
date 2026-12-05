import { useEffect, useState } from "react";
import { Database, DatabaseZap, FileBox, Layers, Loader2, Lock, LockOpen, RotateCcw, Zap } from "lucide-react";
import { asApiError } from "./api";
import type { SessionClient } from "./session";
import type { Engine, Environment } from "./types";
import { keys, platform } from "./platform";

const ENGINE_ICON = { postgres: Database, mysql: DatabaseZap, sqlite: FileBox, redis: Zap, mongo: Layers } as const;

export function EngineIcon({ engine, size = "md" }: { engine: Engine; size?: "sm" | "md" | "lg" }) {
  const Icon = ENGINE_ICON[engine];
  const px = size === "lg" ? 22 : size === "md" ? 15 : 13;
  return (
    <span className={`engine-tile engine-${engine} tile-${size}`}>
      <Icon size={px} strokeWidth={2} />
    </span>
  );
}

export function EnvBadge({ env }: { env: Environment }) {
  return <span className={`env-badge env-${env}`}>{env}</span>;
}

/** A shortcut, written the macOS way ("⌘K"); shown as "Ctrl+K" on Windows and Linux. */
export function Kbd({ children }: { children: React.ReactNode }) {
  return <kbd className="kbd">{typeof children === "string" ? keys(children) : children}</kbd>;
}

/** Read-only marker. `pill` in headers; inline elsewhere (toolbars, status lines). */
export function ReadOnlyTag({ pill = false, children = "Read-only" }: { pill?: boolean; children?: React.ReactNode }) {
  return (
    <span className={pill ? "ro-pill" : "ro-tag"} title="Writes are blocked on this connection">
      <Lock size={pill ? 11 : 10} aria-hidden /> {children}
    </span>
  );
}

/**
 * Read-only marker for a session. On production sessions it offers a Touch ID
 * write unlock (15 minutes, then read-only again) and shows the time left.
 */
export function WriteLock({ client, children }: { client: SessionClient; children?: React.ReactNode }) {
  const [, setTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const until = client.writeUntil;
  useEffect(() => {
    if (!until) return;
    const t = setInterval(() => {
      if (until <= Date.now()) client.lockWrites().catch(() => {});
      setTick((n) => n + 1);
    }, 1000);
    return () => clearInterval(t);
  }, [client, until]);

  if (!client.readOnly) {
    if (!until) return null;
    const left = Math.max(0, until - Date.now());
    const clock = `${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, "0")}`;
    return (
      <span className="write-unlocked" title="Writes are allowed on this production session">
        <LockOpen size={10} aria-hidden /> Writes unlocked · {clock}
        <button className="btn ghost sm" onClick={() => client.lockWrites().catch(() => {})}>
          Lock
        </button>
      </span>
    );
  }
  const unlock = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await client.unlockWrites();
    } catch (e) {
      setError(asApiError(e).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="write-lock">
      <ReadOnlyTag>{children}</ReadOnlyTag>
      {client.prod && (
        <button className="btn ghost sm" onClick={unlock} disabled={busy} title={`Confirm with ${platform.authName}, then allow writes on this session for 15 minutes`}>
          <LockOpen size={12} aria-hidden /> Unlock writes
        </button>
      )}
      {error && (
        <span className="ro-tag" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

/** Centered loading state for a whole view: spinner plus what is loading. */
/** Grey bars in the shape of a grid while rows load, so the layout doesn't jump. */
export function GridSkeleton({ label, rows = 10, cols = 5 }: { label: string; rows?: number; cols?: number }) {
  return (
    <div className="skel-grid" role="status" aria-label={label}>
      {Array.from({ length: rows + 1 }, (_, r) => (
        <div key={r} className={`skel-row${r === 0 ? " head" : ""}`}>
          {Array.from({ length: cols }, (_, c) => (
            <span key={c} className="skel-cell">
              <span className="skel-bar" style={{ width: `${40 + ((r * 7 + c * 13) % 45)}%` }} />
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

/** Placeholder rows for a tree level that is loading. */
export function TreeSkeleton({ indent }: { indent: number }) {
  return (
    <div role="status" aria-label="Loading">
      {[62, 48, 55].map((w, i) => (
        <div key={i} className="skel-tree" style={{ paddingLeft: indent }}>
          <span className="skel-bar" style={{ width: `${w}%` }} />
        </div>
      ))}
    </div>
  );
}

export function Loading({ label }: { label: string }) {
  return (
    <div className="result-empty loading" role="status">
      <Loader2 size={14} className="spin" aria-hidden /> {label}
    </div>
  );
}

/** A load that failed: the message, and a Retry button when it can be retried. */
export function ErrorState({ message, onRetry, inline }: { message: string; onRetry?: () => void; inline?: boolean }) {
  return (
    <div className={`status error ${inline ? "" : "page-inset "}error-state`} role="alert">
      <span>{message}</span>
      {onRetry && (
        <button className="btn sm" onClick={onRetry}>
          <RotateCcw size={12} /> Retry
        </button>
      )}
    </div>
  );
}

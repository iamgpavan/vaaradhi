import { Database, DatabaseZap, FileBox, Layers, Loader2, Lock, Zap } from "lucide-react";
import type { Engine, Environment } from "./types";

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

export function Kbd({ children }: { children: React.ReactNode }) {
  return <kbd className="kbd">{children}</kbd>;
}

/** Read-only marker. `pill` in headers; inline elsewhere (toolbars, status lines). */
export function ReadOnlyTag({ pill = false, children = "Read-only" }: { pill?: boolean; children?: React.ReactNode }) {
  return (
    <span className={pill ? "ro-pill" : "ro-tag"} title="Writes are blocked on this connection">
      <Lock size={pill ? 11 : 10} aria-hidden /> {children}
    </span>
  );
}

/** Centered loading state for a whole view: spinner plus what is loading. */
export function Loading({ label }: { label: string }) {
  return (
    <div className="result-empty loading" role="status">
      <Loader2 size={14} className="spin" aria-hidden /> {label}
    </div>
  );
}

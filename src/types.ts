export type Engine = "postgres" | "redis" | "mongo";
export type Environment = "local" | "dev" | "uat" | "stage" | "prod";
export type TlsMode = "disable" | "require" | "verify-full";

export type SshAuth =
  | { method: "agent" }
  | { method: "password" }
  | { method: "key"; path: string };

export interface SshConfig {
  host: string;
  port: number;
  username: string;
  auth: SshAuth;
}

export interface Profile {
  id?: string;
  name: string;
  engine: Engine;
  environment: Environment;
  host: string;
  port: number;
  database?: string;
  username?: string;
  tls: TlsMode;
  readOnly: boolean;
  ssh?: SshConfig;
  group?: string;
  favorite?: boolean;
}

/** Write-only. The backend never returns secrets. */
export interface SecretsInput {
  dbPassword?: string;
  sshPassword?: string;
  sshKeyPassphrase?: string;
}

export const DEFAULT_PORT: Record<Engine, number> = {
  postgres: 5432,
  redis: 6379,
  mongo: 27017,
};

export const ENGINE_LABEL: Record<Engine, string> = {
  postgres: "PostgreSQL",
  redis: "Redis",
  mongo: "MongoDB",
};

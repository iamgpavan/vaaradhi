import { useEffect, useState, type FormEvent } from "react";
import { FileBox, KeyRound, Lock, Network, Plug, Trash2, X } from "lucide-react";
import { api, asApiError } from "./api";
import { TestStatus } from "./TestStatus";
import { useConnectionTest } from "./useConnectionTest";
import { EngineIcon } from "./ui";
import { isMongoUri, splitMongoUri } from "./mongoUri";
import {
  DEFAULT_PORT,
  ENGINE_LABEL,
  ENGINES as ENGINE_INFO,
  type Engine,
  type Environment,
  type Profile,
  type SecretsInput,
  type SshAuth,
} from "./types";
import { platform } from "./platform";

const ENGINES = Object.keys(ENGINE_INFO) as Engine[];
const ENVS: Environment[] = ["local", "dev", "uat", "stage", "prod"];
const ENV_LABEL: Record<Environment, string> = { local: "Local", dev: "Dev", uat: "UAT", stage: "Stage", prod: "Prod" };

/** What the backend will save: the file only counts when certificates are verified. */
const caFile = (p: Profile) => (p.tls === "verify-full" ? (p.caFile ?? "").trim() : "");

const blank: Profile = {
  name: "",
  engine: "postgres",
  environment: "dev",
  host: "",
  port: DEFAULT_PORT.postgres,
  tls: "verify-full",
  readOnly: false,
};

interface Props {
  initial?: Profile;
  /** Existing group names, for suggestions. */
  groups?: string[];
  onClose: () => void;
  onSaved: (p: Profile) => void;
  onDeleted: () => void;
}

export function ConnectionSheet({ initial, groups = [], onClose, onSaved, onDeleted }: Props) {
  const [p, setP] = useState<Profile>(initial ?? blank);
  const [secrets, setSecrets] = useState<SecretsInput>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const test = useConnectionTest();
  const editing = Boolean(initial?.id);
  const isProd = p.environment === "prod";

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Any edit invalidates the last test result.
  const form = ENGINE_INFO[p.engine].form;
  const set = <K extends keyof Profile>(k: K, v: Profile[K]) => {
    test.reset();
    setP((cur) => ({ ...cur, [k]: v }));
  };
  const setSecret = (k: keyof SecretsInput, v: string) => {
    test.reset();
    setSecrets((s) => ({ ...s, [k]: v }));
  };
  const setSsh = (patch: Partial<NonNullable<Profile["ssh"]>>) => {
    test.reset();
    setP((cur) => ({
      ...cur,
      ssh: { ...(cur.ssh ?? { host: "", port: 22, username: "", auth: { method: "agent" } }), ...patch },
    }));
  };
  // A pasted MongoDB connection string: user and password move to their own
  // fields so the password lands in the Keychain, not the saved profile.
  const setHost = (raw: string) => {
    if (p.engine !== "mongo" || !isMongoUri(raw)) return set("host", raw);
    const u = splitMongoUri(raw);
    test.reset();
    setP((cur) => ({
      ...cur,
      host: u.host,
      // SRV (Atlas) servers only accept TLS and reset plaintext connections.
      tls: u.host.startsWith("mongodb+srv://") && cur.tls === "disable" ? "verify-full" : cur.tls,
      username: u.username ?? cur.username,
      database: cur.database || u.database,
    }));
    if (u.password !== undefined) setSecrets((sec) => ({ ...sec, dbPassword: u.password }));
  };
  const mongoUri = p.engine === "mongo" && isMongoUri(p.host);
  const effective = (): Profile => ({ ...p, readOnly: isProd || p.readOnly });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const saved = await api.saveProfile(effective(), secrets);
      setSecrets({});
      onSaved(saved);
    } catch (err) {
      setError(asApiError(err).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!initial?.id || !confirm(`Delete “${initial.name}” and its saved secrets?`)) return;
    try {
      await api.deleteProfile(initial.id);
      onDeleted();
    } catch (err) {
      setError(asApiError(err).message);
    }
  }

  const runTest = () => test.run(effective(), secrets);
  // The backend drops stored secrets that no longer match the endpoint (same rule
  // as `reusable_secret_ids`), so don't promise a saved one after such an edit.
  const sshAt = (x?: Profile) => (x?.ssh ? `${x.ssh.host}:${x.ssh.port}:${x.ssh.username}` : "");
  const sshMoved = editing && sshAt(initial) !== sshAt(p);
  const dbMoved =
    editing &&
    (sshMoved ||
      initial!.engine !== p.engine ||
      initial!.host !== p.host ||
      initial!.port !== p.port ||
      (initial!.username ?? "") !== (p.username ?? "") ||
      initial!.tls !== p.tls ||
      caFile(initial!) !== caFile(p));
  const placeholder = (moved: boolean) => (!editing ? "" : moved ? "Server changed: enter it again" : `Saved in ${platform.secretStore}`);

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="sheet" onSubmit={submit} autoComplete="off">
        <header className="sheet-head">
          <div>
            <h2>{editing ? initial?.name : "New connection"}</h2>
            <p className="muted">Credentials are stored in your {platform.secretStore}.</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </header>

        <div className="sheet-body">
          <div className="engine-picker">
            {ENGINES.map((en) => (
              <button
                type="button"
                key={en}
                className={`engine-option ${p.engine === en ? "on" : ""}`}
                onClick={() => {
                  test.reset();
                  setP((cur) => ({ ...cur, engine: en, port: DEFAULT_PORT[en], ...(ENGINE_INFO[en].network ? {} : { tls: "disable" as const, ssh: undefined }) }));
                }}
              >
                <EngineIcon engine={en} />
                <span>{ENGINE_LABEL[en]}</span>
              </button>
            ))}
          </div>

          <Section>
            <Row label="Name">
              <input value={p.name} onChange={(e) => set("name", e.target.value)} placeholder="orders-stage" required maxLength={64} autoFocus />
            </Row>
            <Row label="Group">
              <input value={p.group ?? ""} onChange={(e) => set("group", e.target.value || undefined)} placeholder="e.g. Analytics, Payments" maxLength={40} list="vaaradhi-groups" />
              <datalist id="vaaradhi-groups">
                {groups.map((g) => (
                  <option key={g} value={g} />
                ))}
              </datalist>
            </Row>
            <Row label="Environment">
              <div className="seg">
                {ENVS.map((env) => (
                  <button type="button" key={env} className={`${p.environment === env ? "on" : ""} env-${env}`} onClick={() => set("environment", env)}>
                    <span className={`dot env-${env}`} />
                    {ENV_LABEL[env]}
                  </button>
                ))}
              </div>
            </Row>
            {isProd && (
              <p className="hint warn">
                <Lock size={12} /> Production connections are always read-only.
              </p>
            )}
          </Section>

          {!ENGINE_INFO[p.engine].network ? (
            <Section icon={<FileBox size={13} />} title="Database file">
              <Row label="File">
                <input value={p.path ?? ""} onChange={(e) => set("path", e.target.value || undefined)} placeholder="~/data/app.db" required spellCheck={false} />
              </Row>
              <Row label="">
                <label className="toggle">
                  <input type="checkbox" checked={isProd || p.readOnly} disabled={isProd} onChange={(e) => set("readOnly", e.target.checked)} />
                  <span className="switch" />
                  Read-only (opens the file read-only; SQLite refuses every write)
                </label>
              </Row>
            </Section>
          ) : (
          <>
          <Section icon={<Plug size={13} />} title="Server">
            <Row label="Host">
              <div className="inline">
                <input className="grow" value={p.host} onChange={(e) => setHost(e.target.value)} placeholder={p.engine === "mongo" ? "db.internal or mongodb+srv://…" : "db.internal"} required spellCheck={false} />
                <input className="port" type="number" value={p.port} onChange={(e) => set("port", Number(e.target.value))} min={1} max={65535} required aria-label="Port" disabled={mongoUri} title={mongoUri ? "Taken from the connection string" : undefined} />
              </div>
            </Row>
            {mongoUri && p.ssh && (
              <p className="hint warn">A connection string can’t go through an SSH tunnel. Enter a single host instead, or turn the tunnel off.</p>
            )}
            <Row label={form.databaseLabel ?? "Database"}>
              <input
                value={p.database ?? ""}
                onChange={(e) => set("database", e.target.value || undefined)}
                placeholder={form.databasePlaceholder}
                inputMode={form.numericDatabase ? "numeric" : undefined}
                spellCheck={false}
              />
            </Row>
            <Row label="User">
              <input value={p.username ?? ""} onChange={(e) => set("username", e.target.value || undefined)} placeholder={form.userPlaceholder ?? ""} spellCheck={false} />
            </Row>
            <Row label="Password">
              <input type="password" value={secrets.dbPassword ?? ""} onChange={(e) => setSecret("dbPassword", e.target.value)} placeholder={placeholder(dbMoved)} />
            </Row>
            <Row label="TLS">
              <select value={p.tls} onChange={(e) => set("tls", e.target.value as Profile["tls"])}>
                <option value="verify-full">Verify certificate and hostname</option>
                <option value="require">Encrypt, don’t verify certificate</option>
                <option value="disable">Off</option>
              </select>
            </Row>
            {p.tls === "verify-full" && (
              <Row label="CA file">
                <input
                  value={p.caFile ?? ""}
                  onChange={(e) => set("caFile", e.target.value || undefined)}
                  placeholder="Optional: ~/certs/private-ca.pem"
                  aria-label="CA certificate file"
                  title="PEM file of a private CA, such as AWS RDS. Only the certificates in it are trusted for this server."
                  spellCheck={false}
                />
              </Row>
            )}
            {mongoUri && p.host.trim().startsWith("mongodb+srv://") && p.tls === "disable" && (
              <p className="hint warn">mongodb+srv servers (such as Atlas) require TLS and reset connections without it.</p>
            )}
            {p.tls !== "verify-full" && (
              <p className="hint warn">
                {p.tls === "require"
                  ? "Without certificate checks, anyone on the network path can pose as this server and capture the password."
                  : "The password and all data travel unencrypted unless an SSH tunnel carries them."}
              </p>
            )}
            <Row label="">
              <label className="toggle">
                <input type="checkbox" checked={isProd || p.readOnly} disabled={isProd} onChange={(e) => set("readOnly", e.target.checked)} />
                <span className="switch" />
                Read-only
              </label>
            </Row>
          </Section>

          <Section
            icon={<Network size={13} />}
            title="SSH tunnel"
            action={
              <label className="toggle">
                <input type="checkbox" checked={Boolean(p.ssh)} onChange={(e) => (e.target.checked ? setSsh({}) : set("ssh", undefined))} />
                <span className="switch" />
              </label>
            }
          >
            {p.ssh && (
              <>
                <Row label="Host">
                  <div className="inline">
                    <input className="grow" value={p.ssh.host} onChange={(e) => setSsh({ host: e.target.value })} placeholder="bastion.example.com" required spellCheck={false} />
                    <input className="port" type="number" value={p.ssh.port} onChange={(e) => setSsh({ port: Number(e.target.value) })} min={1} max={65535} required aria-label="SSH port" />
                  </div>
                </Row>
                <Row label="User">
                  <input value={p.ssh.username} onChange={(e) => setSsh({ username: e.target.value })} placeholder="ec2-user" required spellCheck={false} />
                </Row>
                <Row label="Auth">
                  <div className="seg">
                    {(["agent", "key", "password"] as SshAuth["method"][]).map((m) => (
                      <button
                        type="button"
                        key={m}
                        className={p.ssh?.auth.method === m ? "on" : ""}
                        onClick={() => setSsh({ auth: m === "key" ? { method: "key", path: "" } : { method: m } })}
                      >
                        {m === "agent" ? "SSH agent" : m === "key" ? "Key file" : "Password"}
                      </button>
                    ))}
                  </div>
                </Row>
                {p.ssh.auth.method === "key" && (
                  <>
                    <Row label="Key file">
                      <input
                        value={p.ssh.auth.path}
                        onChange={(e) => setSsh({ auth: { method: "key", path: e.target.value } })}
                        placeholder="~/.ssh/id_ed25519 or .ppk"
                        required
                        spellCheck={false}
                      />
                    </Row>
                    <Row label="Passphrase">
                      <input type="password" value={secrets.sshKeyPassphrase ?? ""} onChange={(e) => setSecret("sshKeyPassphrase", e.target.value)} placeholder={editing ? `Saved in ${platform.secretStore} (if any)` : "Optional"} />
                    </Row>
                  </>
                )}
                {p.ssh.auth.method === "password" && (
                  <Row label="Password">
                    <input type="password" value={secrets.sshPassword ?? ""} onChange={(e) => setSecret("sshPassword", e.target.value)} placeholder={placeholder(sshMoved)} />
                  </Row>
                )}
                <p className="hint">
                  <KeyRound size={12} /> Host keys are verified against ~/.ssh/known_hosts. New hosts need your approval.
                </p>
              </>
            )}
          </Section>
          </>
          )}

          <TestStatus state={test.state} onRetry={runTest} />
          {error && <div className="status error">{error}</div>}
        </div>

        <footer className="sheet-foot">
          <button type="button" className="btn" onClick={runTest} disabled={test.state.kind === "running" || (ENGINE_INFO[p.engine].network ? !p.host : !p.path)}>
            Test connection
          </button>
          {editing && (
            <button type="button" className="btn ghost danger" onClick={remove}>
              <Trash2 size={14} /> Delete
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy}>
            {busy ? "Saving…" : editing ? "Save" : "Add connection"}
          </button>
        </footer>
      </form>
    </div>
  );
}

function Section({ icon, title, action, children }: { icon?: React.ReactNode; title?: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="section">
      {title && (
        <div className="section-head">
          <span className="section-title">
            {icon}
            {title}
          </span>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="row">
      <span className="row-label">{label}</span>
      <div className="row-control">{children}</div>
    </div>
  );
}

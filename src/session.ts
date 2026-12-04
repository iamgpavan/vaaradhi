import { api, asApiError, type ApiError, type Op, type SessionInfo } from "./api";

export type SessionStatus = "ok" | "reconnecting" | "lost";

const BACKOFF_MS = [500, 1500, 4000];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Stable handle to a live connection. Backend sessions are disposable: when one
 * reports `disconnected`, this reopens it (restoring the database) and retries once.
 * Writes are never retried automatically, so a query can't run twice.
 */
export class SessionClient {
  info: SessionInfo;
  database?: string;
  status: SessionStatus = "ok";
  /**
   * Unsaved editor text (console input, filters, pipelines) keyed by view.
   * In memory only, never on disk: it lives as long as this client, so it
   * survives a view being unmounted (see warm.ts) but not a disconnect.
   */
  readonly drafts = new Map<string, unknown>();
  /** Schema search order picked in a query tab; re-applied when the session is reopened. */
  searchPath?: string[];
  private reconnecting?: Promise<void>;
  private inflight = 0;

  constructor(
    info: SessionInfo,
    readonly profileId: string,
    private readonly onChange: () => void,
  ) {
    this.info = info;
    this.database = info.database ?? undefined;
  }

  /** When unlocked production writes end (ms since epoch). */
  writeUntil?: number;

  get readOnly() {
    return this.info.readOnly;
  }
  get prod() {
    return this.info.prod ?? false;
  }

  /** Production only: Touch ID, then switch to a writable session (15 minutes). */
  async unlockWrites() {
    this.info = await api.unlockWrites(this.info.sessionId, this.database);
    this.writeUntil = this.info.writeMsLeft != null ? Date.now() + this.info.writeMsLeft : undefined;
    await this.restoreSearchPath();
    this.onChange();
  }

  /** Relock: drop the writable session and reconnect read-only. */
  async lockWrites() {
    this.writeUntil = undefined;
    await this.close();
    await this.reconnect();
  }
  get engine() {
    return this.info.engine;
  }
  /** A call (query, scan, ...) is still running. */
  get busy() {
    return this.inflight > 0;
  }

  /** Set the schema search order for every tab on this session; returns the effective order. */
  async setSearchPath(schemas: string[]): Promise<string[]> {
    const r = await this.call<{ schemas: string[] }>({ op: "setSearchPath", schemas });
    this.searchPath = schemas;
    this.onChange();
    return r.schemas;
  }

  private restoreSearchPath() {
    if (!this.searchPath) return Promise.resolve();
    return api.call(this.info.sessionId, { op: "setSearchPath", schemas: this.searchPath }).then(
      () => {},
      () => {},
    );
  }

  /** Record a database switch (used to restore on reconnect and to label the tab). */
  setDatabase(db: string) {
    this.database = db;
    this.onChange();
  }

  private setStatus(s: SessionStatus) {
    this.status = s;
    this.onChange();
  }

  private isRetrySafe(op: Op) {
    if (op.op === "cancel" || op.op === "useDatabase" || op.op === "applyEdits" || op.op === "redisEdit") return false;
    if (op.op === "query") return this.info.readOnly;
    return true;
  }

  async call<T>(op: Op): Promise<T> {
    this.inflight++;
    try {
      return await this.run<T>(op);
    } finally {
      this.inflight--;
    }
  }

  private async run<T>(op: Op): Promise<T> {
    try {
      const r = await api.call<T>(this.info.sessionId, op);
      if (this.status !== "ok") this.setStatus("ok");
      return r;
    } catch (e) {
      const err = asApiError(e);
      if (err.code !== "disconnected" && err.code !== "expired") throw err;
      if (op.op === "cancel") throw err; // nothing to cancel on a closed session
      await this.reconnect();
      // "expired": the session was already closed (idle), so the call never ran and resending is safe.
      if (err.code !== "expired" && !this.isRetrySafe(op)) {
        throw { code: "disconnected", message: "Connection was lost and has been restored. Run it again." } satisfies ApiError;
      }
      return api.call<T>(this.info.sessionId, op);
    }
  }

  cancel() {
    return api.call(this.info.sessionId, { op: "cancel" }).catch(() => {});
  }

  /** Single-flight reconnect with backoff. */
  reconnect(): Promise<void> {
    this.reconnecting ??= (async () => {
      this.setStatus("reconnecting");
      let last: ApiError | undefined;
      for (const wait of BACKOFF_MS) {
        try {
          this.info = await api.openSession(this.profileId, this.database);
          this.writeUntil = undefined; // a reopened session is read-only again
          await this.restoreSearchPath();
          this.setStatus("ok");
          return;
        } catch (e) {
          last = asApiError(e);
          // Host-key and auth problems won't fix themselves; stop retrying.
          if (!["disconnected", "timeout", "connection"].includes(last.code)) break;
          await sleep(wait);
        }
      }
      this.setStatus("lost");
      throw last ?? { code: "disconnected", message: "Could not reconnect" };
    })().finally(() => {
      this.reconnecting = undefined;
    });
    return this.reconnecting;
  }

  close() {
    return api.closeSession(this.info.sessionId).catch(() => {});
  }
}

import type { SessionClient } from "../session";
import type { SchemaTable } from "./SqlEditor";

// One `completions` fetch per session, shared by query tabs (autocomplete) and quick-open.
const cache = new WeakMap<SessionClient, Promise<SchemaTable[]>>();

export function schemaFor(client: SessionClient): Promise<SchemaTable[]> {
  let p = cache.get(client);
  if (!p) {
    p = client.call<SchemaTable[]>({ op: "completions" }).then((r) => (Array.isArray(r) ? r : []), () => []);
    cache.set(client, p);
  }
  return p;
}

/** Forget a session's tables (after DDL), so the next lookup fetches them again. */
export function invalidateSchema(client: SessionClient) {
  cache.delete(client);
}

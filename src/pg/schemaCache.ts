import type { SessionClient } from "../session";
import type { SchemaTable } from "./SqlEditor";

// One `completions` fetch per session, shared by query tabs (autocomplete) and quick-open.
const cache = new WeakMap<SessionClient, Promise<SchemaTable[]>>();

/**
 * Fetch once per session and share the promise. A failed fetch resolves to
 * `fallback` for the callers waiting on it but is not kept, so the next lookup
 * tries again instead of staying empty for the rest of the session.
 */
function cached<T>(map: WeakMap<SessionClient, Promise<T>>, client: SessionClient, fetch: () => Promise<T>, fallback: T): Promise<T> {
  let p = map.get(client);
  if (!p) {
    const mine: Promise<T> = fetch().catch(() => {
      if (map.get(client) === mine) map.delete(client);
      return fallback;
    });
    p = mine;
    map.set(client, p);
  }
  return p;
}

export function schemaFor(client: SessionClient): Promise<SchemaTable[]> {
  return cached(cache, client, () => client.call<SchemaTable[]>({ op: "completions" }).then((r) => (Array.isArray(r) ? r : [])), []);
}

const schemas = new WeakMap<SessionClient, Promise<string[]>>();
const paths = new WeakMap<SessionClient, Promise<string[]>>();

/** Schema names of a session's database (Postgres `browse` root), shared by its query tabs. */
export function schemasFor(client: SessionClient): Promise<string[]> {
  return cached(schemas, client, () => client.call<{ name: string }[]>({ op: "browse", path: [] }).then((n) => (Array.isArray(n) ? n.map((x) => x.name) : [])), []);
}

/** The session's effective search_path, fetched once; `client.searchPath` overrides it after a change. */
export function searchPathFor(client: SessionClient): Promise<string[]> {
  return cached(paths, client, () => client.call<{ schemas: string[] }>({ op: "searchPath" }).then((r) => r?.schemas ?? []), []);
}

/** Forget a session's tables and schemas (after DDL), so the next lookup fetches them again. */
export function invalidateSchema(client: SessionClient) {
  cache.delete(client);
  schemas.delete(client);
}

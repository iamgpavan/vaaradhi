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

const schemas = new WeakMap<SessionClient, Promise<string[]>>();
const paths = new WeakMap<SessionClient, Promise<string[]>>();

/** Schema names of a session's database (Postgres `browse` root), shared by its query tabs. */
export function schemasFor(client: SessionClient): Promise<string[]> {
  let p = schemas.get(client);
  if (!p) {
    p = client.call<{ name: string }[]>({ op: "browse", path: [] }).then((n) => (Array.isArray(n) ? n.map((x) => x.name) : []), () => []);
    schemas.set(client, p);
  }
  return p;
}

/** The session's effective search_path, fetched once; `client.searchPath` overrides it after a change. */
export function searchPathFor(client: SessionClient): Promise<string[]> {
  let p = paths.get(client);
  if (!p) {
    p = client.call<{ schemas: string[] }>({ op: "searchPath" }).then((r) => r?.schemas ?? [], () => []);
    paths.set(client, p);
  }
  return p;
}

/** Forget a session's tables and schemas (after DDL), so the next lookup fetches them again. */
export function invalidateSchema(client: SessionClient) {
  cache.delete(client);
  schemas.delete(client);
}

/** Per-connection UI memory in localStorage: open tabs, expanded databases, pinned tables. */
import type { Doc } from "./DocView";

export type Remembered = { db: string; kind: "query" } | { db: string; kind: "table"; schema: string; table: string };

const DOCS_KEY = "vaaradhi.docs.v1";
const EXPANDED_KEY = "vaaradhi.expanded.v1";
export const MAX_DOCS = 20;

export function loadDocs(pid: string): Remembered[] {
  try {
    return JSON.parse(localStorage.getItem(DOCS_KEY) ?? "{}")[pid] ?? [];
  } catch {
    return [];
  }
}
/** What is remembered of the open tabs. Query text is never persisted: it can contain
 * sensitive literals. The overview tab is not remembered: it opens with every connection anyway. */
export const remembered = (docs: Doc[]): Remembered[] =>
  docs.filter((d) => d.kind === "table" || d.kind === "query").map((d) => (d.kind === "table" ? { db: d.db, kind: d.kind, schema: d.schema, table: d.table } : { db: d.db, kind: "query" }));

export function saveDocs(pid: string, list: Remembered[]) {
  try {
    const all = JSON.parse(localStorage.getItem(DOCS_KEY) ?? "{}");
    all[pid] = list;
    localStorage.setItem(DOCS_KEY, JSON.stringify(all));
  } catch {
    /* best-effort */
  }
}

/** Databases expanded in the sidebar, per connection (names only). */
export function loadExpanded(pid: string): string[] | undefined {
  try {
    const v = JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? "{}")[pid];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !x.includes("\u0000")) : undefined;
  } catch {
    return undefined;
  }
}
export function saveExpanded(pid: string, dbs: Iterable<string>) {
  try {
    const all = JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? "{}");
    all[pid] = [...dbs];
    localStorage.setItem(EXPANDED_KEY, JSON.stringify(all));
  } catch {
    /* best-effort */
  }
}

const PINNED_KEY = "vaaradhi.pinned.v1";

/** Databases (or MySQL schemas) pinned to the top of the tree, per connection. */
export function loadPinned(pid: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(PINNED_KEY) ?? "{}")[pid];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
export function savePinned(pid: string, names: string[]) {
  try {
    const all = JSON.parse(localStorage.getItem(PINNED_KEY) ?? "{}");
    all[pid] = names;
    localStorage.setItem(PINNED_KEY, JSON.stringify(all));
  } catch {
    /* best-effort */
  }
}

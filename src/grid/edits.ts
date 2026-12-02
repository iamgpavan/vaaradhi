// Staged grid changes for a table tab: cell updates, row deletes and new rows.
// Nothing is written until the user saves; then `toEdits` produces the
// `applyEdits` request (column names + text values, rows keyed by primary key).

import { quoteIdent } from "../pg/sql";

export type Cell = string | null;

export interface Staged {
  /** Loaded row index → column name → new value. */
  updates: Record<number, Record<string, Cell>>;
  /** Loaded row indexes marked for delete. */
  deletes: number[];
  /** New rows: only the columns the user set (others get their defaults). */
  inserts: Record<string, Cell>[];
}

export const EMPTY_STAGED: Staged = { updates: {}, deletes: [], inserts: [] };

export type Edit =
  | { kind: "update"; key: Record<string, Cell>; set: Record<string, Cell> }
  | { kind: "delete"; key: Record<string, Cell> }
  | { kind: "insert"; values: Record<string, Cell> };

export function changeCount(s: Staged): number {
  return Object.values(s.updates).filter((u) => Object.keys(u).length).length + s.deletes.length + s.inserts.length;
}

/** Stage a value for a loaded row; staging the original value again drops the change. */
export function stageUpdate(s: Staged, row: number, col: string, value: Cell, original: Cell): Staged {
  const cur = { ...(s.updates[row] ?? {}) };
  if (value === original) delete cur[col];
  else cur[col] = value;
  const updates = { ...s.updates, [row]: cur };
  if (!Object.keys(cur).length) delete updates[row];
  return { ...s, updates };
}

export function stageInsertValue(s: Staged, i: number, col: string, value: Cell): Staged {
  return { ...s, inserts: s.inserts.map((r, j) => (j === i ? { ...r, [col]: value } : r)) };
}

export function toggleDelete(s: Staged, row: number): Staged {
  return { ...s, deletes: s.deletes.includes(row) ? s.deletes.filter((r) => r !== row) : [...s.deletes, row] };
}

export const addInsert = (s: Staged, values: Record<string, Cell> = {}): Staged => ({ ...s, inserts: [values, ...s.inserts] });
export const dropInsert = (s: Staged, i: number): Staged => ({ ...s, inserts: s.inserts.filter((_, j) => j !== i) });

/** The request for `applyEdits`. Updates to rows also marked for delete are dropped. */
export function toEdits(s: Staged, columns: string[], rows: Cell[][], pk: string[]): Edit[] {
  const keyOf = (row: number) => Object.fromEntries(pk.map((k) => [k, rows[row][columns.indexOf(k)]]));
  const out: Edit[] = [];
  for (const [r, set] of Object.entries(s.updates)) {
    const row = Number(r);
    if (s.deletes.includes(row) || !Object.keys(set).length) continue;
    out.push({ kind: "update", key: keyOf(row), set });
  }
  for (const row of s.deletes) out.push({ kind: "delete", key: keyOf(row) });
  for (const values of s.inserts) out.push({ kind: "insert", values });
  return out;
}

const literal = (v: Cell) => (v == null ? "NULL" : `'${v.replace(/'/g, "''")}'`);

/** Readable SQL for the review dialog. Display only: the backend builds its own statements with bound values. */
export function previewSql(engine: string, schema: string, table: string, edits: Edit[]): string {
  const q = (n: string) => quoteIdent(engine, n);
  const t = `${q(schema)}.${q(table)}`;
  const where = (key: Record<string, Cell>) =>
    Object.entries(key)
      .map(([k, v]) => `${q(k)} = ${literal(v)}`)
      .join(" AND ");
  return edits
    .map((e) => {
      if (e.kind === "update") {
        const set = Object.entries(e.set).map(([k, v]) => `${q(k)} = ${literal(v)}`);
        return `UPDATE ${t} SET ${set.join(", ")} WHERE ${where(e.key)};`;
      }
      if (e.kind === "delete") return `DELETE FROM ${t} WHERE ${where(e.key)};`;
      const cols = Object.keys(e.values);
      return cols.length
        ? `INSERT INTO ${t} (${cols.map(q).join(", ")}) VALUES (${cols.map((c) => literal(e.values[c])).join(", ")});`
        : `INSERT INTO ${t} DEFAULT VALUES;`;
    })
    .join("\n");
}

/** Values cut by the backend's cell limit (10,000 bytes plus "…") can't be edited safely. */
const MAX_CELL = 10_000;
export function looksClipped(v: Cell): boolean {
  return v != null && v.endsWith("…") && new TextEncoder().encode(v).length > MAX_CELL - 4;
}

/** Binary columns are shown as text the server can't take back as the same bytes. */
export const isBinaryType = (type?: string) => !!type && /bytea|blob|binary/i.test(type);

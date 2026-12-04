/** Comparing two query results row by row, matched on key columns. */

export interface Side {
  columns: string[];
  rows: (string | null)[][];
}

export interface Changed {
  left: number;
  right: number;
  /** Shared columns whose values differ. */
  cells: string[];
}

export interface Diff {
  key: string[];
  /** Columns present on one side only (not compared). */
  onlyLeft: string[];
  onlyRight: string[];
  /** Row indexes in `right` with keys missing on the left. */
  added: number[];
  /** Row indexes in `left` with keys missing on the right. */
  removed: number[];
  changed: Changed[];
  same: number;
  /** Rows whose key repeats on their side; matching them would be a guess, so they're skipped. */
  duplicates: number;
}

/** Most rows compared per side. */
export const MAX_COMPARE = 50_000;

/** `id` when both sides have it (any case), else the first shared column. */
export function defaultKey(left: string[], right: string[]): string[] {
  const shared = left.filter((c) => right.includes(c));
  const id = shared.find((c) => c.toLowerCase() === "id");
  return id ? [id] : shared.slice(0, 1);
}

export function compare(left: Side, right: Side, key: string[]): Diff {
  if (!key.length) throw new Error("Pick at least one key column");
  const missing = key.filter((k) => !left.columns.includes(k) || !right.columns.includes(k));
  if (missing.length) throw new Error(`Key column not in both results: ${missing.join(", ")}`);
  if (left.rows.length > MAX_COMPARE || right.rows.length > MAX_COMPARE) throw new Error(`Results over ${MAX_COMPARE.toLocaleString()} rows can't be compared`);

  const shared = left.columns.filter((c) => right.columns.includes(c));
  const li = shared.map((c) => left.columns.indexOf(c));
  const ri = shared.map((c) => right.columns.indexOf(c));
  const keyOf = (side: Side, row: (string | null)[], at = key.map((k) => side.columns.indexOf(k))) => JSON.stringify(at.map((i) => row[i]));

  // Index each side by key; keys that repeat on either side are skipped.
  const index = (side: Side) => {
    const first = new Map<string, number>();
    const count = new Map<string, number>();
    const at = key.map((k) => side.columns.indexOf(k));
    side.rows.forEach((r, i) => {
      const k = keyOf(side, r, at);
      if (!first.has(k)) first.set(k, i);
      count.set(k, (count.get(k) ?? 0) + 1);
    });
    return { first, count };
  };
  const L = index(left);
  const R = index(right);
  const skip = (k: string) => (L.count.get(k) ?? 0) > 1 || (R.count.get(k) ?? 0) > 1;
  let duplicates = 0;
  for (const side of [L, R]) for (const [k, n] of side.count) if (skip(k)) duplicates += n;

  const diff: Diff = {
    key,
    onlyLeft: left.columns.filter((c) => !right.columns.includes(c)),
    onlyRight: right.columns.filter((c) => !left.columns.includes(c)),
    added: [],
    removed: [],
    changed: [],
    same: 0,
    duplicates,
  };
  for (const [k, l] of L.first) {
    if (skip(k)) continue;
    const r = R.first.get(k);
    if (r === undefined) {
      diff.removed.push(l);
      continue;
    }
    const cells = shared.filter((_, j) => left.rows[l][li[j]] !== right.rows[r][ri[j]]);
    if (cells.length) diff.changed.push({ left: l, right: r, cells });
    else diff.same++;
  }
  for (const [k, r] of R.first) if (!skip(k) && !L.first.has(k)) diff.added.push(r);
  diff.added.sort((a, b) => a - b);
  diff.removed.sort((a, b) => a - b);
  return diff;
}

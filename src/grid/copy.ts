// Plain-text formats for copying and exporting grid data. Values are strings or
// NULL exactly as the grid shows them (clipped cells keep their "…").

export type Cell = string | null;

const tsvCell = (v: Cell) => (v == null ? "" : v.replace(/[\t\n\r]/g, " "));
const csvCell = (v: Cell) => (v == null ? "" : /[",\n\r]/.test(v) || /^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
// Backslashes first, so a value's own `\` can't cancel the `\|` added after it.
const mdCell = (v: Cell) => (v == null ? "NULL" : v.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r\n|[\r\n]/g, "<br>"));

export function toTsv(columns: string[], rows: Cell[][], header = true): string {
  const lines = rows.map((r) => r.map(tsvCell).join("\t"));
  return (header ? [columns.map(tsvCell).join("\t"), ...lines] : lines).join("\n");
}

export function toCsv(columns: string[], rows: Cell[][]): string {
  return [columns, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** Object keys for `columns`: a repeated name gets a suffix (`id`, `id_2`), as in Export all. */
function jsonKeys(columns: string[]): string[] {
  const seen = new Set<string>();
  return columns.map((c) => {
    let key = c;
    for (let i = 2; seen.has(key); i++) key = `${c}_${i}`;
    seen.add(key);
    return key;
  });
}

export function toJson(columns: string[], rows: Cell[][]): string {
  const keys = jsonKeys(columns);
  const objs = rows.map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i] ?? null])));
  return JSON.stringify(objs, null, 2);
}

export function toMarkdown(columns: string[], rows: Cell[][]): string {
  const head = `| ${columns.map(mdCell).join(" | ")} |`;
  const rule = `| ${columns.map(() => "---").join(" | ")} |`;
  return [head, rule, ...rows.map((r) => `| ${r.map(mdCell).join(" | ")} |`)].join("\n");
}

/** Rows per INSERT statement (the backend export uses the same). */
export const INSERT_BATCH = 100;

const sqlIdent = (engine: string, s: string) => (engine === "mysql" ? "`" + s.replace(/`/g, "``") + "`" : '"' + s.replace(/"/g, '""') + '"');
const sqlLiteral = (engine: string, v: Cell) => {
  if (v == null) return "NULL";
  const s = v.replace(/'/g, "''");
  // MySQL reads a backslash as an escape by default.
  return `'${engine === "mysql" ? s.replace(/\\/g, "\\\\") : s}'`;
};

/**
 * INSERT statements for `rows`, values as string literals, NULL bare. `skip(i, c)`
 * leaves a column out of row `i` (a new row's unset column, so the table default
 * applies). Consecutive rows with the same columns share a statement.
 */
export function toSqlInsert(engine: string, table: string[], columns: string[], rows: Cell[][], skip?: (row: number, col: number) => boolean): string {
  if (!rows.length) return "";
  const name = table.map((p) => sqlIdent(engine, p)).join(".");
  const used = rows.map((_, i) => columns.map((_, c) => !skip?.(i, c)));
  const out: string[] = [];
  let i = 0;
  while (i < rows.length) {
    const key = used[i].join();
    let j = i + 1;
    while (j < rows.length && j - i < INSERT_BATCH && used[j].join() === key) j++;
    const cols = columns.map((_, c) => c).filter((c) => used[i][c]);
    if (!cols.length)
      // Every column left to its default.
      for (let k = i; k < j; k++) out.push(engine === "mysql" ? `INSERT INTO ${name} () VALUES ();` : `INSERT INTO ${name} DEFAULT VALUES;`);
    else
      out.push(
        `INSERT INTO ${name} (${cols.map((c) => sqlIdent(engine, columns[c])).join(", ")}) VALUES\n` +
          rows
            .slice(i, j)
            .map((r) => `(${cols.map((c) => sqlLiteral(engine, r[c])).join(", ")})`)
            .join(",\n") +
          ";",
      );
    i = j;
  }
  return out.join("\n\n") + "\n";
}

export async function copyText(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
}

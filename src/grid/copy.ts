// Plain-text formats for copying and exporting grid data. Values are strings or
// NULL exactly as the grid shows them (clipped cells keep their "…").

export type Cell = string | null;

const tsvCell = (v: Cell) => (v == null ? "" : v.replace(/[\t\n\r]/g, " "));
const csvCell = (v: Cell) => (v == null ? "" : /[",\n\r]/.test(v) || /^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const mdCell = (v: Cell) => (v == null ? "NULL" : v.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>"));

export function toTsv(columns: string[], rows: Cell[][], header = true): string {
  const lines = rows.map((r) => r.map(tsvCell).join("\t"));
  return (header ? [columns.map(tsvCell).join("\t"), ...lines] : lines).join("\n");
}

export function toCsv(columns: string[], rows: Cell[][]): string {
  return [columns, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

export function toJson(columns: string[], rows: Cell[][]): string {
  const objs = rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i] ?? null])));
  return JSON.stringify(objs, null, 2);
}

export function toMarkdown(columns: string[], rows: Cell[][]): string {
  const head = `| ${columns.map(mdCell).join(" | ")} |`;
  const rule = `| ${columns.map(() => "---").join(" | ")} |`;
  return [head, rule, ...rows.map((r) => `| ${r.map(mdCell).join(" | ")} |`)].join("\n");
}

export async function copyText(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
}

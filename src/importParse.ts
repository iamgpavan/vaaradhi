/** Preview parsing for the import dialog. The backend parses the whole file itself. */

export type ImportFormat = "csv" | "json";

export interface Preview {
  format: ImportFormat;
  /** Column names: CSV header (or "Column 1"…), or JSON keys seen. */
  columns: string[];
  /** Up to 50 records, values as text (null = missing / JSON null). */
  rows: (string | null)[][];
  /** Exact record count when the whole file was parsed (JSON arrays). */
  total?: number;
}

export const PREVIEW_ROWS = 50;

/** RFC 4180 records, stopping after `max`. A trailing partial record (cut preview) is dropped. */
export function parseCsv(text: string, delim: string, max = PREVIEW_ROWS + 1, complete = false): string[][] {
  const out: string[][] = [];
  let rec: string[] = [];
  let field = "";
  let quoted = false;
  let atStart = true;
  let i = 0;
  const n = text.length;
  while (i < n && out.length < max) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && atStart) {
      quoted = true;
      atStart = false;
    } else if (c === delim) {
      rec.push(field);
      field = "";
      atStart = true;
    } else if (c === "\r" && text[i + 1] === "\n") {
      // CRLF: the \n ends the record.
    } else if (c === "\n") {
      rec.push(field);
      if (!(rec.length === 1 && rec[0] === "")) out.push(rec);
      rec = [];
      field = "";
      atStart = true;
    } else {
      field += c;
      atStart = false;
    }
    i++;
  }
  if (complete && i >= n && !quoted && (field || rec.length)) {
    rec.push(field);
    out.push(rec);
  }
  return out;
}

/** The likeliest delimiter from the first line: the most frequent of , ; tab |. */
export function detectDelimiter(text: string): string {
  const line = text.slice(0, text.indexOf("\n") < 0 ? undefined : text.indexOf("\n"));
  const counts = [",", ";", "\t", "|"].map((d) => [d, line.split(d).length - 1] as const);
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 0 ? counts[0][0] : ",";
}

export function guessFormat(name: string, head: string): ImportFormat {
  if (/\.(json|ndjson|jsonl)$/i.test(name)) return "json";
  if (/\.(csv|tsv|txt)$/i.test(name)) return "csv";
  return /^\s*[[{]/.test(head) ? "json" : "csv";
}

const cell = (v: unknown): string | null => (v === null || v === undefined ? null : typeof v === "string" ? v : JSON.stringify(v));

/**
 * Preview from the start of the file (`head`), or from the whole text when it is
 * small enough (`whole`), which a JSON array needs to parse.
 */
export function preview(format: ImportFormat, head: string, opts: { delimiter: string; header: boolean; whole?: string }): Preview {
  if (format === "csv") {
    const complete = opts.whole !== undefined;
    const recs = parseCsv(opts.whole ?? head, opts.delimiter, PREVIEW_ROWS + 1, complete);
    const width = Math.max(0, ...recs.map((r) => r.length));
    const columns = opts.header && recs[0] ? recs[0] : Array.from({ length: width }, (_, i) => `Column ${i + 1}`);
    const body = (opts.header ? recs.slice(1) : recs).slice(0, PREVIEW_ROWS);
    return { format, columns, rows: body.map((r) => columns.map((_, i) => r[i] ?? null)) };
  }
  let records: Record<string, unknown>[] = [];
  let total: number | undefined;
  const text = (opts.whole ?? head).trimStart();
  if (text.startsWith("[")) {
    if (opts.whole === undefined) throw new Error("This JSON file is too large to preview; use NDJSON (one object per line) or a smaller file");
    const all = JSON.parse(text);
    if (!Array.isArray(all)) throw new Error("Expected an array of objects");
    records = all.slice(0, PREVIEW_ROWS);
    total = all.length;
  } else {
    const lines = text.split("\n").filter((l) => l.trim());
    // The last line of a cut preview may be partial.
    const usable = opts.whole === undefined ? lines.slice(0, -1) : lines;
    records = usable.slice(0, PREVIEW_ROWS).map((l, i) => {
      try {
        return JSON.parse(l);
      } catch {
        throw new Error(`Line ${i + 1} is not valid JSON`);
      }
    });
  }
  const columns: string[] = [];
  for (const r of records) {
    if (!r || typeof r !== "object" || Array.isArray(r)) throw new Error("Every JSON record must be an object");
    for (const k of Object.keys(r)) if (!columns.includes(k)) columns.push(k);
  }
  return { format, columns, rows: records.map((r) => columns.map((c) => cell(r[c]))), total };
}

/** Rough record count for the confirmation (line breaks; quoted ones overcount slightly). */
export function approxRecords(bytes: Uint8Array, format: ImportFormat, header: boolean): number {
  let lines = 0;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) lines++;
  if (bytes.length && bytes[bytes.length - 1] !== 10) lines++;
  return Math.max(0, lines - (format === "csv" && header ? 1 : 0));
}

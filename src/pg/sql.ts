// SQL lexing for the editor: highlighting, statement splitting and completion context.
// Mirrors the backend's statement rules (quotes, E'' escapes, dollar quotes, nested comments).

export type TokenKind = "keyword" | "string" | "number" | "comment" | "ident" | "quoted" | "param" | "op" | "space" | "punct";

export interface Token {
  kind: TokenKind;
  text: string;
  start: number;
}

export const KEYWORDS = new Set(
  `select from where and or not in is null as on join left right inner outer full cross natural using group by order
  having limit offset distinct union all except intersect insert into values update set delete create alter drop table
  index view materialized sequence schema database if exists cascade restrict primary key foreign references unique check
  default constraint begin commit rollback transaction savepoint release explain analyze verbose buffers with recursive
  returning case when then else end asc desc nulls first last true false like ilike similar between any some cast
  coalesce count sum avg min max over partition window filter lateral grant revoke truncate vacuum only show
  interval timestamp date time varchar text integer bigint boolean jsonb json uuid numeric serial exists array`
    .split(/\s+/)
    .filter(Boolean),
);

const identStart = (c: string) => /[A-Za-z_À-￿]/.test(c);
const identPart = (c: string) => /[A-Za-z0-9_$À-￿]/.test(c);

export function tokenize(sql: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const n = sql.length;
  const push = (kind: TokenKind, start: number, end: number) => out.push({ kind, text: sql.slice(start, end), start });

  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];
    const start = i;

    if (/\s/.test(c)) {
      while (i < n && /\s/.test(sql[i])) i++;
      push("space", start, i);
    } else if (c === "-" && next === "-") {
      while (i < n && sql[i] !== "\n") i++;
      push("comment", start, i);
    } else if (c === "/" && next === "*") {
      let depth = 0;
      while (i < n) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
          if (depth === 0) break;
        } else i++;
      }
      push("comment", start, i);
    } else if (c === "'" || ((c === "e" || c === "E") && next === "'" && (i === 0 || !identPart(sql[i - 1])))) {
      const escapes = c !== "'";
      i += escapes ? 2 : 1;
      while (i < n) {
        if (escapes && sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      push("string", start, i);
    } else if (c === '"' || c === "`") {
      i++;
      while (i < n && sql[i] !== c) i++;
      i = Math.min(n, i + 1);
      push("quoted", start, i);
    } else if (c === "$" && (i === 0 || !identPart(sql[i - 1]))) {
      let j = i + 1;
      if (j < n && identStart(sql[j])) while (j < n && /[A-Za-z0-9_]/.test(sql[j])) j++;
      if (sql[j] === "$") {
        const tag = sql.slice(i, j + 1);
        const close = sql.indexOf(tag, j + 1);
        i = close < 0 ? n : close + tag.length;
        push("string", start, i);
      } else if (/[0-9]/.test(sql[i + 1] ?? "")) {
        i++;
        while (i < n && /[0-9]/.test(sql[i])) i++;
        push("param", start, i);
      } else {
        i++;
        push("op", start, i);
      }
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(next ?? ""))) {
      while (i < n && /[0-9._eE]/.test(sql[i])) i++;
      push("number", start, i);
    } else if (identStart(c)) {
      while (i < n && identPart(sql[i])) i++;
      push(KEYWORDS.has(sql.slice(start, i).toLowerCase()) ? "keyword" : "ident", start, i);
    } else if (/[;,().]/.test(c)) {
      i++;
      push("punct", start, i);
    } else {
      i++;
      push("op", start, i);
    }
  }
  return out;
}

export interface Statement {
  text: string;
  start: number;
  end: number;
}

/** Split into non-empty statements with source offsets. */
export function splitStatements(sql: string): Statement[] {
  const out: Statement[] = [];
  let start = 0;
  let meaningful = false;
  const flush = (end: number) => {
    if (meaningful) {
      const raw = sql.slice(start, end);
      const lead = raw.length - raw.trimStart().length;
      out.push({ text: raw.trim(), start: start + lead, end: start + raw.trimEnd().length });
    }
  };
  for (const t of tokenize(sql)) {
    if (t.kind === "punct" && t.text === ";") {
      flush(t.start);
      start = t.start + 1;
      meaningful = false;
    } else if (t.kind !== "space" && t.kind !== "comment") {
      meaningful = true;
    }
  }
  flush(sql.length);
  return out;
}

/** The statement containing (or ending just before) the cursor. */
export function statementAt(sql: string, cursor: number): Statement | undefined {
  const all = splitStatements(sql);
  return all.find((s) => cursor >= s.start && cursor <= s.end + 1) ?? all.filter((s) => s.end < cursor).pop() ?? all[0];
}

export interface CompletionContext {
  /** Partial word being typed. */
  prefix: string;
  /** Start offset of the prefix. */
  from: number;
  /** Qualifier before a dot, e.g. `u` in `u.na`. */
  qualifier?: string;
  /** Previous keyword, e.g. "from". */
  after?: string;
}

export function completionContext(sql: string, cursor: number): CompletionContext {
  let from = cursor;
  while (from > 0 && /[A-Za-z0-9_$]/.test(sql[from - 1])) from--;
  const prefix = sql.slice(from, cursor);
  let qualifier: string | undefined;
  if (sql[from - 1] === ".") {
    let q = from - 1;
    while (q > 0 && /[A-Za-z0-9_"]/.test(sql[q - 1])) q--;
    qualifier = sql.slice(q, from - 1).replace(/"/g, "");
  }
  const before = tokenize(sql.slice(0, from)).filter((t) => t.kind !== "space" && t.kind !== "comment");
  const lastKw = [...before].reverse().find((t) => t.kind === "keyword" || t.kind === "punct");
  return { prefix, from, qualifier, after: lastKw?.kind === "keyword" ? lastKw.text.toLowerCase() : undefined };
}

/** Map aliases in a statement to table names: `from users u join orders o` → {u: users, o: orders}. */
export function aliases(statement: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /\b(?:from|join)\s+((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\.(?:"[^"]+"|[A-Za-z_][\w$]*))?)(?:\s+(?:as\s+)?([A-Za-z_][\w$]*))?/gi;
  for (const m of statement.matchAll(re)) {
    const table = m[1].replace(/"/g, "").split(".").pop()!;
    out[table.toLowerCase()] = table;
    if (m[2] && !KEYWORDS.has(m[2].toLowerCase())) out[m[2].toLowerCase()] = table;
  }
  return out;
}

/** Table "Copy as SQL INSERT" names when the query's table is unclear. */
export const QUERY_RESULT_TABLE = ["query_result"];

const unquoteIdent = (text: string): string | undefined => {
  const q = text[0];
  if ((q !== '"' && q !== "`") || text.length < 2 || text[text.length - 1] !== q) return undefined;
  return text.slice(1, -1).replace(q === "`" ? /``/g : /""/g, q);
};

/**
 * Table a query result inserts into: the FROM table of a plain single-table
 * SELECT, else `query_result`. Joins, CTEs, subqueries, set operations and
 * anything the parser is unsure about keep the fallback.
 */
export function insertTable(sql: string, engine = "postgres"): string[] {
  const tokens = tokenize(sql).filter((t) => t.kind !== "space" && t.kind !== "comment");
  if (tokens[tokens.length - 1]?.text === ";") tokens.pop();
  const first = tokens[0];
  if (first?.kind !== "keyword" || first.text.toLowerCase() !== "select") return QUERY_RESULT_TABLE;
  let depth = 0;
  let from = -1;
  let selects = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "punct" && t.text === "(") depth++;
    else if (t.kind === "punct" && t.text === ")") {
      if (--depth < 0) return QUERY_RESULT_TABLE;
    } else if (t.kind === "punct" && t.text === ";") return QUERY_RESULT_TABLE;
    else if (t.kind === "keyword") {
      const word = t.text.toLowerCase();
      if (word === "select") {
        // A nested SELECT is a subquery: too much to reason about.
        if (depth > 0) return QUERY_RESULT_TABLE;
        selects++;
      } else if (depth === 0) {
        if (word === "from") {
          if (from >= 0) return QUERY_RESULT_TABLE;
          from = i;
        } else if (["join", "union", "intersect", "except", "into", "with"].includes(word)) return QUERY_RESULT_TABLE;
      }
    }
  }
  if (depth !== 0 || selects !== 1 || from < 0) return QUERY_RESULT_TABLE;
  const parts: string[] = [];
  let i = from + 1;
  for (;;) {
    const t = tokens[i];
    if (!t) return QUERY_RESULT_TABLE;
    if (t.kind === "ident") parts.push(engine === "postgres" ? t.text.toLowerCase() : t.text);
    else if (t.kind === "quoted") {
      const next = tokens[i + 1];
      if (next?.kind === "quoted" && t.start + t.text.length === next.start) return QUERY_RESULT_TABLE;
      const name = unquoteIdent(t.text);
      if (name === undefined) return QUERY_RESULT_TABLE;
      parts.push(name);
    } else return QUERY_RESULT_TABLE;
    i++;
    if (tokens[i]?.kind === "punct" && tokens[i].text === ".") {
      i++;
      continue;
    }
    break;
  }
  // An optional alias, then only clauses (keywords) or the end.
  if (tokens[i]?.kind === "keyword" && tokens[i].text.toLowerCase() === "as") i++;
  if (tokens[i]?.kind === "ident" || tokens[i]?.kind === "quoted") i++;
  const rest = tokens[i];
  return rest && rest.kind !== "keyword" ? QUERY_RESULT_TABLE : parts;
}

/** Quote an identifier for the engine's SQL dialect. */
export function quoteIdent(engine: string, name: string): string {
  return engine === "mysql" ? "`" + name.replace(/`/g, "``") + "`" : '"' + name.replace(/"/g, '""') + '"';
}

/** Starter query for a table opened from the tree. */
export const selectStar = (engine: string, schema: string, table: string) =>
  `SELECT * FROM ${quoteIdent(engine, schema)}.${quoteIdent(engine, table)} LIMIT 100;`;

// SQL formatter for the query editor. Works on the editor's tokens, so strings,
// quoted names, comments and dollar quotes are copied as they are. It only changes
// whitespace and the case of clause keywords, and checks that: if the tokens of
// the result differ from the input's, the input is returned unchanged.

import { tokenize, type Token } from "./sql";

/** Keywords that start a clause on its own line. */
const CLAUSE = new Set(["select", "from", "where", "having", "limit", "offset", "values", "set", "returning", "with", "union", "except", "intersect", "update", "insert", "delete", "window", "group", "order"]);
/** First words of a join. */
const JOIN = new Set(["join", "left", "right", "inner", "full", "cross", "natural"]);
/** Keywords written in upper case. Types and function names keep the user's case. */
const UPPER = new Set([
  ...CLAUSE,
  ...JOIN,
  "by", "and", "or", "not", "in", "is", "null", "as", "on", "outer", "using", "distinct", "all", "into", "case", "when", "then", "else", "end",
  "asc", "desc", "nulls", "first", "last", "like", "ilike", "between", "exists", "recursive", "lateral", "over", "partition", "filter", "true", "false",
]);

const INDENT = "  ";

interface Frame {
  /** Paren depth at which this (sub)query's clauses live. */
  depth: number;
  /** Indent level of its clause keywords. */
  base: number;
  clause?: string;
}

const significant = (t: Token) => t.kind !== "space";

/** Format one or more statements. Returns `sql` unchanged if it cannot be formatted safely. */
export function formatSql(sql: string): string {
  const all = tokenize(sql);
  const toks = all.filter(significant);
  if (!toks.length) return sql;

  const lines: string[] = [];
  let line = "";
  const flush = () => {
    if (line.trim()) lines.push(line.replace(/\s+$/, ""));
    line = "";
  };
  const newline = (level: number) => {
    flush();
    line = INDENT.repeat(Math.max(0, level));
  };
  const atLineStart = () => !line.trim();

  let depth = 0;
  let stack: Frame[] = [{ depth: 0, base: 0 }];
  let betweenOpen = false;
  let forceBreak = false;
  /** Whether the source had whitespace before token i (in `toks`). */
  const spaced = (i: number) => {
    const prev = toks[i - 1];
    return !!prev && prev.start + prev.text.length < toks[i].start;
  };

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const prev = toks[i - 1];
    const next = toks[i + 1];
    const frame = stack[stack.length - 1];
    const kw = t.kind === "keyword" ? t.text.toLowerCase() : undefined;
    const prevKw = prev?.kind === "keyword" ? prev.text.toLowerCase() : undefined;
    const atClauseDepth = depth === frame.depth;
    const text = kw && UPPER.has(kw) ? t.text.toUpperCase() : t.text;

    if (forceBreak) {
      newline(frame.base + (frame.clause ? 1 : 0));
      forceBreak = false;
    }

    // Where this token starts a new line.
    if (kw && atClauseDepth && CLAUSE.has(kw) && !(kw === "from" && prevKw === "delete")) {
      newline(frame.base);
      frame.clause = kw;
    } else if (kw && atClauseDepth && JOIN.has(kw) && !(prevKw && JOIN.has(prevKw)) && next?.text !== "(") {
      newline(frame.base);
      frame.clause = "join";
    } else if ((kw === "and" || kw === "or") && atClauseDepth && frame.clause && ["where", "having", "join"].includes(frame.clause)) {
      if (kw === "and" && betweenOpen) betweenOpen = false;
      else newline(frame.base + 1);
    }
    if (kw === "between") betweenOpen = true;

    // Spacing before the token.
    if (atLineStart()) {
      // nothing
    } else if (t.text === "," || t.text === ";" || t.text === ")" || t.text === "." || prev?.text === "(" || prev?.text === ".") {
      // tight
    } else if (prev?.text === ",") {
      line += " ";
    } else if (spaced(i)) {
      line += " ";
    }
    line += text;

    // After the token.
    if (t.text === "(") {
      depth++;
      const nk = next?.kind === "keyword" ? next.text.toLowerCase() : "";
      if (nk === "select" || nk === "with") stack.push({ depth, base: frame.base + 2 });
    } else if (t.text === ")") {
      // `line` already ends with ")"; a subquery's closing paren goes on its own line.
      if (stack.length > 1 && frame.depth === depth) {
        stack.pop();
        line = line.slice(0, -1);
        newline(frame.base - 1);
        line += ")";
      }
      depth = Math.max(0, depth - 1);
    } else if (t.text === "," && atClauseDepth && frame.clause === "select") {
      newline(frame.base + 1);
    } else if (t.text === ";") {
      flush();
      lines.push("");
      depth = 0;
      stack = [{ depth: 0, base: 0 }];
      betweenOpen = false;
    } else if (t.kind === "comment" && t.text.startsWith("--")) {
      forceBreak = true;
    }
  }
  flush();
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  const out = lines.join("\n");

  // Safety: same tokens (ignoring whitespace and keyword case), or no change.
  const norm = (s: string) => tokenize(s).filter(significant).map((t) => (t.kind === "keyword" ? t.text.toLowerCase() : t.text));
  const a = norm(sql);
  const b = norm(out);
  if (a.length !== b.length || a.some((x, i) => x !== b[i])) return sql;
  return out;
}

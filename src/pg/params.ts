import type { Engine } from "../types";
import { tokenize } from "./sql";

/** A value for one placeholder; `null` sends SQL NULL. */
export interface QueryParam {
  name: string;
  value: string | null;
}

const BEFORE_COLON = /[\s(,=<>+\-*/|!%^~&]/;

/**
 * Placeholder names in a statement, in order of first use: `id` for `:id`, `1` for
 * `$1` (Postgres) and for the first `?` (MySQL, SQLite). Mirrors the backend's
 * `engine::params`, which binds them; strings, quoted names, comments, dollar
 * quotes, `::casts` and `a[i:j]` slices are not placeholders.
 */
export function placeholders(sql: string, engine: Engine): string[] {
  const out: string[] = [];
  const add = (n: string) => out.includes(n) || out.push(n);
  const tokens = tokenize(sql);
  let positional = 0;
  tokens.forEach((t, i) => {
    if (t.kind === "param" && engine === "postgres") add(t.text.slice(1).replace(/^0+(?=\d)/, ""));
    else if (t.kind === "op" && t.text === "?" && engine !== "postgres") add(String(++positional));
    else if (t.kind === "op" && t.text === ":") {
      const next = tokens[i + 1];
      const prev = sql[t.start - 1];
      if (
        next &&
        next.start === t.start + 1 &&
        (next.kind === "ident" || next.kind === "keyword") &&
        /^[A-Za-z_À-￿]/.test(next.text) &&
        (prev === undefined || BEFORE_COLON.test(prev))
      )
        add(next.text.replace(/\$.*/, ""));
    }
  });
  return out;
}

/** How a placeholder name is shown: `:id`, `$1`, or `?1`. */
export function label(name: string, engine: Engine): string {
  if (!/^\d+$/.test(name)) return `:${name}`;
  return engine === "postgres" ? `$${name}` : `?${name}`;
}

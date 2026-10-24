import { describe, expect, it } from "vitest";
import { aliases, completionContext, splitStatements, statementAt, tokenize } from "../pg/sql";

const texts = (sql: string) => splitStatements(sql).map((s) => s.text);

describe("splitStatements (matches backend rules)", () => {
  it("splits on top-level semicolons only", () => {
    expect(texts("select 1; select 2;")).toEqual(["select 1", "select 2"]);
    expect(texts("  ;; -- nothing\n")).toEqual([]);
  });
  it("ignores semicolons in strings, identifiers, comments and dollar quotes", () => {
    expect(texts("select ';'")).toHaveLength(1);
    expect(texts("select 'it''s; fine'")).toHaveLength(1);
    expect(texts("select E'a\\'; b'")).toHaveLength(1);
    expect(texts('select "a;b" from t')).toHaveLength(1);
    expect(texts("select 1 -- ; x")).toHaveLength(1);
    expect(texts("select /* ; /* ; */ */ 1")).toHaveLength(1);
    expect(texts("select $tag$ ; $$ ; $tag$")).toHaveLength(1);
    expect(texts("select $1; select 2")).toHaveLength(2);
  });
  it("keeps offsets that point back into the source", () => {
    const sql = "select 1;\n  select 2 ;";
    for (const s of splitStatements(sql)) expect(sql.slice(s.start, s.end)).toBe(s.text);
  });
});

describe("statementAt", () => {
  const sql = "select 1;\nselect 2;\nselect 3";
  it("finds the statement under the cursor", () => {
    expect(statementAt(sql, 2)?.text).toBe("select 1");
    expect(statementAt(sql, 13)?.text).toBe("select 2");
    expect(statementAt(sql, sql.length)?.text).toBe("select 3");
  });
  it("uses the previous statement when the cursor sits after a semicolon", () => {
    expect(statementAt("select 1;   ", 11)?.text).toBe("select 1");
  });
});

describe("tokenize", () => {
  it("classifies keywords, identifiers, strings and params", () => {
    const kinds = tokenize("SELECT name FROM t WHERE id = $1 AND x = 'a'").filter((t) => t.kind !== "space").map((t) => t.kind);
    expect(kinds).toEqual(["keyword", "ident", "keyword", "ident", "keyword", "ident", "op", "param", "keyword", "ident", "op", "string"]);
  });
  it("round-trips the source text", () => {
    const sql = "select \"A\", E'x\\'y', $$q$$ /* c */ -- d\n from t";
    expect(tokenize(sql).map((t) => t.text).join("")).toBe(sql);
  });
});

describe("completion helpers", () => {
  it("detects prefix, qualifier and previous keyword", () => {
    expect(completionContext("select * from us", 16)).toMatchObject({ prefix: "us", after: "from" });
    expect(completionContext("select u.na from users u", 11)).toMatchObject({ prefix: "na", qualifier: "u" });
  });
  it("resolves aliases", () => {
    expect(aliases("select * from public.users u join orders as o on o.uid = u.id")).toMatchObject({ u: "users", o: "orders", users: "users" });
  });
});

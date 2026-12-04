import { describe, expect, it } from "vitest";
import { formatSql } from "../pg/format";
import { tokenize } from "../pg/sql";

const same = (a: string, b: string) => {
  const n = (s: string) => tokenize(s).filter((t) => t.kind !== "space").map((t) => (t.kind === "keyword" ? t.text.toLowerCase() : t.text));
  expect(n(b)).toEqual(n(a));
};

describe("formatSql", () => {
  it("puts clauses and select items on their own lines", () => {
    expect(formatSql("select id,name, email from users u left join orders o on o.user_id=u.id where u.active and o.total>=10 order by id desc limit 5")).toBe(
      [
        "SELECT id,",
        "  name,",
        "  email",
        "FROM users u",
        "LEFT JOIN orders o ON o.user_id=u.id",
        "WHERE u.active",
        "  AND o.total>=10",
        "ORDER BY id DESC",
        "LIMIT 5",
      ].join("\n"),
    );
  });

  it("indents subqueries and keeps BETWEEN … AND together", () => {
    expect(formatSql("select * from (select a from t where x between 1 and 2) s where s.a in (select b from u)")).toBe(
      [
        "SELECT *",
        "FROM (",
        "    SELECT a",
        "    FROM t",
        "    WHERE x BETWEEN 1 AND 2",
        "  ) s",
        "WHERE s.a IN (",
        "    SELECT b",
        "    FROM u",
        "  )",
      ].join("\n"),
    );
  });

  it("never changes strings, quoted names, comments, casts or dollar quotes", () => {
    const sql = `select 'from where', "Order Total", x::int, $$ select 1 $$ -- keep me\nfrom "My Table" where note = E'it\\'s'`;
    const out = formatSql(sql);
    same(sql, out);
    expect(out).toContain("'from where'");
    expect(out).toContain('"Order Total"');
    expect(out).toContain("x::int");
    expect(out).toContain("$$ select 1 $$");
    expect(out).toContain("-- keep me\n");
  });

  it("keeps function calls and their case", () => {
    expect(formatSql("select count(*), coalesce(a, b) from t group by date_trunc('day', at)")).toBe(
      ["SELECT count(*),", "  coalesce(a, b)", "FROM t", "GROUP BY date_trunc('day', at)"].join("\n"),
    );
  });

  it("separates statements with a blank line", () => {
    expect(formatSql("select 1; select 2;")).toBe("SELECT 1;\n\nSELECT 2;");
  });

  it("formats CTEs and window functions", () => {
    const sql = "with recent as (select * from orders where at > now() - interval '1 day') select id, row_number() over (partition by user_id order by at) from recent";
    const out = formatSql(sql);
    same(sql, out);
    expect(out.split("\n")[0]).toBe("WITH recent AS (");
    expect(out).toContain("OVER (PARTITION BY user_id ORDER BY at)");
  });

  it("returns the input unchanged when it holds nothing to format", () => {
    expect(formatSql("   ")).toBe("   ");
  });
});

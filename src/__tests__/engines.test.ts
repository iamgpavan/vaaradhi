import { describe, expect, it } from "vitest";
import { ENGINES, DEFAULT_PORT, databaseLabel } from "../types";
import { splitStatements } from "../pg/sql";

describe("engine registry", () => {
  it("every network engine has a real default port; file engines have none", () => {
    for (const [name, e] of Object.entries(ENGINES)) {
      if (e.network) expect(e.defaultPort, name).toBeGreaterThan(0);
      else expect(e.defaultPort, name).toBe(0);
      expect(DEFAULT_PORT[name as keyof typeof ENGINES]).toBe(e.defaultPort);
    }
  });

  it("every SQL engine can explain; ANALYZE is opt-in per engine", () => {
    for (const [name, e] of Object.entries(ENGINES)) {
      if (e.model === "sql") expect(e.explain?.plain, name).toMatch(/^EXPLAIN /);
      else expect(e.explain, name).toBeUndefined();
    }
    expect(ENGINES.sqlite.explain?.analyze).toBeUndefined();
  });

  it("database display names come from the registry, not engine checks", () => {
    expect(databaseLabel("redis", "3")).toBe("db3");
    expect(databaseLabel("postgres", "orders")).toBe("orders");
    for (const [name, e] of Object.entries(ENGINES)) expect(e.form.databasePlaceholder, name).toBeTruthy();
  });
});

describe("dialect-neutral splitting", () => {
  it("treats backtick identifiers as quoted", () => {
    expect(splitStatements("select `a;b` from t; select 2")).toHaveLength(2);
  });
});

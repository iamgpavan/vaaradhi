// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));

import { label, placeholders } from "../pg/params";
import { QueryDoc } from "../pg/QueryDoc";
import { SessionClient } from "../session";

describe("placeholders", () => {
  it("finds :name, $n and ? by engine, not lookalikes", () => {
    const sql = "select :a, x::text, arr[i:j], ':b', \":c\", $$ :d $$, $2, :a -- :f\n /* :g */ from t where y = $10";
    expect(placeholders(sql, "postgres")).toEqual(["a", "2", "10"]);
    expect(placeholders("select ?, '?', :n, ?", "mysql")).toEqual(["1", "n", "2"]);
    expect(placeholders("select doc ? 'k'", "postgres")).toEqual([]);
    expect(placeholders("f(a => :v)", "postgres")).toEqual(["v"]);
    expect(label("id", "postgres")).toBe(":id");
    expect(label("1", "postgres")).toBe("$1");
    expect(label("1", "sqlite")).toBe("?1");
  });
});

describe("parameter bar", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    invoke.mockImplementation(async (cmd: string, args?: { op?: { op: string } }) =>
      cmd === "session_call" && args?.op?.op === "query"
        ? { columns: ["n"], rows: [["1"]], rowCount: 1, truncated: false, affected: null, elapsedMs: 1 }
        : [],
    );
  });

  const queries = () => invoke.mock.calls.filter(([c, a]) => c === "session_call" && a.op.op === "query").map(([, a]) => a.op);

  it("asks for values first, then runs with them bound", async () => {
    const client = new SessionClient({ sessionId: "s", engine: "postgres", server: "x", database: "app", readOnly: true }, "p", () => {});
    const v = render(<QueryDoc client={client} active sql={"select * from t where id = :id and k = $1"} onSqlChange={() => {}} />);
    await act(async () => fireEvent.click(v.getByRole("button", { name: /^Run\s*⌘↵$/ })));
    expect(queries()).toHaveLength(0);
    const bar = v.getByRole("group", { name: "Query parameters" });
    expect(bar.textContent).toContain(":id");
    expect(bar.textContent).toContain("$1");

    fireEvent.change(v.getByLabelText(":id"), { target: { value: "x' or '1'='1" } });
    fireEvent.click(v.getAllByRole("button", { name: "NULL" })[1]);
    await act(async () => fireEvent.keyDown(v.getByLabelText(":id"), { key: "Enter" }));
    expect(queries()).toEqual([
      {
        op: "query",
        text: "select * from t where id = :id and k = $1",
        params: [
          { name: "id", value: "x' or '1'='1" },
          { name: "1", value: null },
        ],
      },
    ]);

    // Running again with the same placeholders uses the bar's values straight away.
    await act(async () => fireEvent.click(v.getByRole("button", { name: /^Run\s*⌘↵$/ })));
    expect(queries()).toHaveLength(2);

    // Escape closes the bar.
    fireEvent.keyDown(v.getByLabelText(":id"), { key: "Escape" });
    expect(v.queryByRole("group", { name: "Query parameters" })).toBeNull();
  });

  it("runs plain statements without a bar or params", async () => {
    const client = new SessionClient({ sessionId: "s", engine: "postgres", server: "x", database: "app", readOnly: true }, "p", () => {});
    const v = render(<QueryDoc client={client} active sql="select 1::int" onSqlChange={() => {}} />);
    await act(async () => fireEvent.click(v.getByRole("button", { name: /^Run\s*⌘↵$/ })));
    expect(queries()).toEqual([{ op: "query", text: "select 1::int" }]);
    expect(v.queryByRole("group", { name: "Query parameters" })).toBeNull();
  });
});

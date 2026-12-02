// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TableDoc, type TableState } from "../pg/TableDoc";
import type { SessionClient } from "../session";

afterEach(() => cleanup());

describe("TableDoc restore", () => {
  it("keeps typed operators for restored filters when the reload fails", async () => {
    const client = { call: () => Promise.reject({ kind: "Query", message: "boom" }), drafts: new Map() } as unknown as SessionClient;
    const state: TableState = {
      mode: "data",
      sort: [],
      limit: 200,
      columns: [{ name: "age", type: "integer" }],
      filter: {
        rows: [{ id: "r1", column: "age", op: "gt", value: "5", value2: "" }],
        any: false,
        raw: "",
        showRaw: false,
        applied: { any: false, filters: [{ column: "age", op: "gt", value: "5" }] },
      },
    };
    const r = render(<TableDoc client={client} schema="public" table="t" state={state} />);
    // The failed load reopens the editor next to its conditions.
    const op = (await waitFor(() => r.getByLabelText("Operator"))) as HTMLSelectElement;
    expect(op.value).toBe("gt");
  });
});

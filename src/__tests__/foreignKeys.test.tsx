// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, i) => ({ key: i, index: i, start: i * 28 })),
    getTotalSize: () => count * 28,
  }),
}));

import { TableDoc } from "../pg/TableDoc";
import { SessionClient } from "../session";

afterEach(() => (cleanup(), invoke.mockReset()));

const edges = [
  { name: "dv_user", fromSchema: "public", fromTable: "document_verifications", fromColumns: ["user_id"], toSchema: "public", toTable: "users", toColumns: ["id"] },
  { name: "dv_doc", fromSchema: "public", fromTable: "document_verifications", fromColumns: ["tenant", "document_id"], toSchema: "public", toTable: "documents", toColumns: ["tenant", "id"] },
  { name: "audit_dv", fromSchema: "audit", fromTable: "dv_log", fromColumns: ["verification_id"], toSchema: "public", toTable: "document_verifications", toColumns: ["id"] },
  { name: "guess", fromSchema: "public", fromTable: "document_verifications", fromColumns: ["note"], toSchema: "public", toTable: "notes", toColumns: ["id"], inferred: true },
];

async function mount(rows: (string | null)[][], graphEdges = edges) {
  invoke.mockImplementation((cmd: string, a?: { op: { op: string } }) => {
    if (cmd !== "session_call") return Promise.resolve(undefined);
    switch (a!.op.op) {
      case "tableRows":
        return Promise.resolve({ columns: ["id", "user_id", "tenant", "document_id", "note"].map((name) => ({ name, type: "text" })), rows, total: rows.length, estimated: false, elapsedMs: 1 });
      case "tableStructure":
        return Promise.resolve({ columns: [{ name: "id", primaryKey: true }] });
      case "schemaGraph":
        return Promise.resolve({ tables: [], edges: graphEdges, truncated: false });
    }
    return Promise.resolve([]);
  });
  const onOpenTable = vi.fn();
  const client = new SessionClient({ sessionId: "s1", engine: "postgres", server: "PostgreSQL 16", database: "app", readOnly: true }, "p1", () => {});
  let v!: ReturnType<typeof render>;
  await act(async () => {
    v = render(<TableDoc client={client} schema="public" table="document_verifications" active onOpenTable={onOpenTable} />);
  });
  await act(async () => {});
  return { v, onOpenTable };
}

const cell = (v: ReturnType<typeof render>, r: number, c: number) => v.container.querySelectorAll(".dg-row")[r].querySelectorAll(".dg-cell:not(.dg-num)")[c] as HTMLElement;
/** The foreign key items of the open cell menu (the grid adds Copy / Export items too). */
const menu = (v: ReturnType<typeof render>) =>
  v
    .queryAllByRole("menuitem")
    .map((m) => [m.textContent, (m as HTMLButtonElement).disabled])
    .filter(([t]) => /^(Open|Rows in) /.test(String(t)));

describe("foreign key navigation", () => {
  it("marks FK cells and offers the referenced row and referencing rows, even read-only", async () => {
    const { v, onOpenTable } = await mount([["70", "513397", "t1", "128595", "x"]]);
    expect(cell(v, 0, 1).classList.contains("fk")).toBe(true);
    expect(cell(v, 0, 0).classList.contains("fk")).toBe(false);
    expect(cell(v, 0, 4).classList.contains("fk")).toBe(false); // inferred edges are ignored

    fireEvent.contextMenu(cell(v, 0, 1));
    expect(menu(v)).toEqual([
      ["Open users where id = 513397", false],
      ["Rows in audit.dv_log where verification_id = 70", false],
    ]);
    fireEvent.click(v.getByRole("menuitem", { name: "Open users where id = 513397" }));
    expect(onOpenTable).toHaveBeenCalledWith("public", "users", expect.objectContaining({ mode: "data", sort: [] }));
    const view = onOpenTable.mock.calls[0][2];
    expect(view.filter.applied).toEqual({ any: false, raw: undefined, filters: [{ column: "id", op: "eq", value: "513397" }] });
  });

  it("composite keys filter on every column; a NULL part disables the jump", async () => {
    const { v, onOpenTable } = await mount([["1", "5", "t1", "9", null], ["2", "5", null, "9", null]]);
    fireEvent.contextMenu(cell(v, 0, 3));
    fireEvent.click(v.getByRole("menuitem", { name: "Open documents where tenant = t1 and id = 9" }));
    expect(onOpenTable.mock.calls[0][2].filter.applied.filters).toEqual([
      { column: "tenant", op: "eq", value: "t1" },
      { column: "id", op: "eq", value: "9" },
    ]);
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.contextMenu(cell(v, 1, 3));
    expect(menu(v)).toContainEqual(["Open documents where tenant = NULL and id = 9", true]);
  });

  it("lists the first 12 referencing tables, then More… reaches the rest", async () => {
    const many = Array.from({ length: 15 }, (_, i) => ({
      name: `fk_${i}`,
      fromSchema: "public",
      fromTable: `child_${String(i).padStart(2, "0")}`,
      fromColumns: ["parent_id"],
      toSchema: "public",
      toTable: "document_verifications",
      toColumns: ["id"],
    }));
    const { v, onOpenTable } = await mount([["70", "513397", "t1", "128595", "x"]], many);
    fireEvent.contextMenu(cell(v, 0, 0));
    const items = menu(v).filter(([t]) => String(t).startsWith("Rows in "));
    expect(items).toHaveLength(12);
    expect(items[0][0]).toBe("Rows in child_00 where parent_id = 70");
    expect(items[11][0]).toBe("Rows in child_11 where parent_id = 70");

    fireEvent.click(v.getByRole("menuitem", { name: "More… (3 more referencing tables)" }));
    expect(v.getByRole("dialog", { name: "Referencing tables" })).toBeTruthy();
    // The tables the menu left out come first; all 15 are reachable.
    const choices = [...v.getByRole("dialog").querySelectorAll(".palette-item")].map((b) => b.textContent);
    expect(choices).toHaveLength(15);
    expect(choices[0]).toContain("child_12 where parent_id = 70");

    const search = v.getByPlaceholderText("Search referencing tables…");
    fireEvent.change(search, { target: { value: "child_14" } });
    const left = [...v.getByRole("dialog").querySelectorAll(".palette-item")] as HTMLButtonElement[];
    expect(left).toHaveLength(1);
    fireEvent.click(left[0]);
    expect(onOpenTable).toHaveBeenCalledWith("public", "child_14", expect.objectContaining({ mode: "data" }));
    expect(onOpenTable.mock.calls[0][2].filter.applied.filters).toEqual([{ column: "parent_id", op: "eq", value: "70" }]);
    expect(v.queryByRole("dialog", { name: "Referencing tables" })).toBeNull();
  });


  it("qualifies cross-schema referencing tables with the same name and keeps keys distinct", async () => {
    const sameName = [
      ...Array.from({ length: 12 }, (_, i) => ({
        name: `fk_${i}`,
        fromSchema: "public",
        fromTable: `child_${String(i).padStart(2, "0")}`,
        fromColumns: ["parent_id"],
        toSchema: "public",
        toTable: "document_verifications",
        toColumns: ["id"],
      })),
      { name: "fk_a_orders", fromSchema: "a", fromTable: "orders", fromColumns: ["verification_id"], toSchema: "public", toTable: "document_verifications", toColumns: ["id"] },
      { name: "fk_b_orders", fromSchema: "b", fromTable: "orders", fromColumns: ["verification_id"], toSchema: "public", toTable: "document_verifications", toColumns: ["id"] },
    ];
    const { v, onOpenTable } = await mount([["70", "513397", "t1", "128595", "x"]], sameName);
    fireEvent.contextMenu(cell(v, 0, 0));
    fireEvent.click(v.getByRole("menuitem", { name: "More… (2 more referencing tables)" }));
    const choices = [...v.getByRole("dialog").querySelectorAll(".palette-item")].map((b) => b.textContent);
    expect(choices[0]).toContain("a.orders where verification_id = 70");
    expect(choices[1]).toContain("b.orders where verification_id = 70");
    fireEvent.click(v.getByRole("dialog").querySelectorAll(".palette-item")[1] as HTMLButtonElement);
    expect(onOpenTable).toHaveBeenCalledWith("b", "orders", expect.objectContaining({ mode: "data" }));
  });

  it("omits More… when every referencing table fits in the menu", async () => {
    const { v } = await mount([["70", "513397", "t1", "128595", "x"]]);
    fireEvent.contextMenu(cell(v, 0, 0));
    expect(v.queryByRole("menuitem", { name: /^More…/ })).toBeNull();
  });

  it("closes More… on reload when fewer rows come back", async () => {
    const many = Array.from({ length: 13 }, (_, i) => ({
      name: `fk_${i}`,
      fromSchema: "public",
      fromTable: `child_${String(i).padStart(2, "0")}`,
      fromColumns: ["parent_id"],
      toSchema: "public",
      toTable: "document_verifications",
      toColumns: ["id"],
    }));
    const row0: (string | null)[] = ["70", "513397", "t1", "128595", "x"];
    const row1: (string | null)[] = ["71", "513398", "t1", "128596", "y"];
    const { v } = await mount([row0, row1], many);

    fireEvent.contextMenu(cell(v, 1, 0));
    fireEvent.click(v.getByRole("menuitem", { name: "More… (1 more referencing tables)" }));
    expect(v.getByRole("dialog", { name: "Referencing tables" })).toBeTruthy();

    invoke.mockImplementation((cmd: string, a?: { op: { op: string } }) => {
      if (cmd !== "session_call") return Promise.resolve(undefined);
      if (a!.op.op === "tableRows") {
        return Promise.resolve({ columns: ["id", "user_id", "tenant", "document_id", "note"].map((name) => ({ name, type: "text" })), rows: [row0], total: 1, estimated: false, elapsedMs: 1 });
      }
      return Promise.resolve([]);
    });

    await act(async () => {
      fireEvent.keyDown(window, { key: "r", metaKey: true });
    });
    await act(async () => {});

    expect(v.queryByRole("dialog", { name: "Referencing tables" })).toBeNull();
    expect(v.container.querySelectorAll(".dg-row")).toHaveLength(1);
  });
});

import { SqlConnection } from "../pg/SqlConnection";
import { Parking } from "../warm";

describe("jumping between table tabs", () => {
  it("opens the referenced table filtered, then reuses that tab for the next jump", async () => {
    const info = { sessionId: "s-app", engine: "postgres" as const, server: "PostgreSQL 16", database: "app", readOnly: true };
    invoke.mockImplementation((cmd: string, a?: { op: { op: string; table?: string; filters?: unknown[] } }) => {
      if (cmd === "open_session") return Promise.resolve(info);
      if (cmd !== "session_call") return Promise.resolve(undefined);
      const op = a!.op;
      if (op.op === "completions") return Promise.resolve([{ schema: "public", name: "orders", columns: [] }, { schema: "public", name: "users", columns: [] }]);
      if (op.op === "tableStructure") return Promise.resolve({ columns: [{ name: "id", primaryKey: true }] });
      if (op.op === "schemaGraph") return Promise.resolve({ tables: [], truncated: false, edges: [{ name: "o_u", fromSchema: "public", fromTable: "orders", fromColumns: ["user_id"], toSchema: "public", toTable: "users", toColumns: ["id"] }] });
      if (op.op === "tableRows")
        return Promise.resolve(
          op.table === "orders"
            ? { columns: [{ name: "id", type: "int" }, { name: "user_id", type: "int" }], rows: [["1", "7"], ["2", "8"]], total: 2, estimated: false, elapsedMs: 1 }
            : { columns: [{ name: "id", type: "int" }], rows: [], total: 0, estimated: false, elapsedMs: 1 },
        );
      return Promise.resolve([]);
    });
    const client = new SessionClient(info, "p1", () => {});
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = render(<SqlConnection profileId="p1" initial={client} visible makeClient={(i) => new SessionClient(i, "p1", () => {})} onSummary={() => {}} parking={new Parking()} />);
    });
    await act(async () => fireEvent.keyDown(window, { key: "p", metaKey: true }));
    const input = v.getByPlaceholderText("Open table…");
    await act(async () => fireEvent.change(input, { target: { value: "orders" } }));
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    await act(async () => {});

    const usersRows = () => invoke.mock.calls.filter(([c, a]) => c === "session_call" && a.op.op === "tableRows" && a.op.table === "users").map(([, a]) => a.op.filters);
    const tabs = () => v.getAllByRole("tab").map((t) => t.textContent);
    const visibleCell = (r: number, c: number) => v.container.querySelector(".tab-body:not([hidden])")!.querySelectorAll(".dg-row")[r].querySelectorAll(".dg-cell:not(.dg-num)")[c] as HTMLElement;

    fireEvent.contextMenu(visibleCell(0, 1));
    await act(async () => fireEvent.click(v.getByRole("menuitem", { name: "Open users where id = 7" })));
    expect(usersRows()).toEqual([[{ column: "id", op: "eq", value: "7" }]]);
    const count = tabs().length;

    // Back to orders, jump with another user: the users tab is reused and refiltered.
    await act(async () => fireEvent.mouseDown(v.getAllByRole("tab").find((t) => t.textContent?.includes("orders"))!, { button: 0 }));
    fireEvent.contextMenu(visibleCell(1, 1));
    await act(async () => fireEvent.click(v.getByRole("menuitem", { name: "Open users where id = 8" })));
    expect(usersRows()[usersRows().length - 1]).toEqual([{ column: "id", op: "eq", value: "8" }]);
    expect(tabs().length).toBe(count);
  });
});

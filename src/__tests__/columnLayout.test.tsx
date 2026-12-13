// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, i) => ({ key: i, index: i, start: i * 28 })),
    getTotalSize: () => count * 28,
  }),
}));

import { DEFAULT_LAYOUT, arrange, move, toggle, type ColumnLayout } from "../grid/columnLayout";
import { ColumnPicker } from "../grid/ColumnPicker";
import { TableDoc } from "../pg/TableDoc";
import { SessionClient } from "../session";

afterEach(() => (cleanup(), invoke.mockReset()));

describe("arrange", () => {
  const names = ["id", "name", "email", "created"];
  it("orders, hides, and appends columns the layout doesn't know", () => {
    expect(arrange(names, { order: [], hidden: [] })).toEqual([0, 1, 2, 3]);
    expect(arrange(names, { order: ["email", "id"], hidden: ["created"] })).toEqual([2, 0, 1]);
    expect(arrange(names, { order: ["gone", "name"], hidden: ["gone"] })).toEqual([1, 0, 2, 3]);
  });
  it("never hides every column", () => {
    expect(arrange(["a", "b"], { order: [], hidden: ["a", "b"] })).toEqual([0, 1]);
  });
  it("moves within the full order, hidden columns included", () => {
    const l = toggle({ order: [], hidden: [] }, "name", false);
    const m = move(names, l, "email", -1);
    expect(m.order).toEqual(["id", "email", "name", "created"]);
    expect(arrange(names, m)).toEqual([0, 2, 3]);
    expect(move(names, m, "id", -1)).toBe(m);
    expect(toggle(m, "name", true).hidden).toEqual([]);
  });
});

function Picker({ names }: { names: string[] }) {
  const [layout, setLayout] = useState<ColumnLayout>(DEFAULT_LAYOUT);
  return <ColumnPicker names={names} layout={layout} onChange={setLayout} />;
}

describe("column picker drag and drop", () => {
  const names = ["id", "name", "email"];
  const labels = (v: ReturnType<typeof render>) => [...v.container.querySelectorAll(".col-picker-pop li label span")].map((e) => e.textContent);
  const row = (v: ReturnType<typeof render>, n: string) => v.getByRole("checkbox", { name: n }).closest("li")!;

  it("reorders a column dropped on another row", () => {
    const v = render(<Picker names={names} />);
    fireEvent.click(v.getByRole("button", { name: "Columns" }));

    fireEvent.dragStart(row(v, "email"));
    fireEvent.dragOver(row(v, "id"));
    fireEvent.drop(row(v, "id"));
    expect(labels(v)).toEqual(["email", "id", "name"]);

    fireEvent.dragStart(row(v, "email"));
    fireEvent.drop(row(v, "name"));
    expect(labels(v)).toEqual(["id", "name", "email"]);

    // Dropping a row on itself changes nothing.
    fireEvent.dragStart(row(v, "name"));
    fireEvent.drop(row(v, "name"));
    expect(labels(v)).toEqual(["id", "name", "email"]);
  });

  it("keeps the move buttons working after a drag", () => {
    const v = render(<Picker names={names} />);
    fireEvent.click(v.getByRole("button", { name: "Columns" }));
    fireEvent.dragStart(row(v, "email"));
    fireEvent.drop(row(v, "id"));
    fireEvent.click(v.getByRole("button", { name: "Move id left" }));
    expect(labels(v)).toEqual(["id", "email", "name"]);
  });
});

async function mount(client: SessionClient) {
  let v!: ReturnType<typeof render>;
  await act(async () => {
    v = render(<TableDoc client={client} schema="public" table="users" active />);
  });
  await act(async () => {});
  return v;
}

const headers = (v: ReturnType<typeof render>) => [...v.container.querySelectorAll(".dg-th-name")].map((e) => e.textContent);
const cells = (v: ReturnType<typeof render>, r: number) => [...v.container.querySelectorAll(".dg-row")[r].querySelectorAll(".dg-cell:not(.dg-num)")] as HTMLElement[];

describe("column picker in a table tab", () => {
  const setup = () => {
    invoke.mockImplementation((cmd: string, a?: { op: { op: string } }) => {
      if (cmd !== "session_call") return Promise.resolve(undefined);
      if (a!.op.op === "tableRows")
        return Promise.resolve({ columns: ["id", "name", "email"].map((name) => ({ name, type: "text" })), rows: [["1", "Ann", "ann@x.io"]], total: 1, estimated: false, elapsedMs: 1 });
      if (a!.op.op === "tableStructure") return Promise.resolve({ columns: [{ name: "id", primaryKey: true }] });
      return Promise.resolve([]);
    });
    return new SessionClient({ sessionId: "s1", engine: "postgres", server: "PostgreSQL 16", database: "app", readOnly: false }, "p1", () => {});
  };

  it("hides and reorders columns; edits still land on the right column; layout survives a remount", async () => {
    const client = setup();
    const v = await mount(client);
    expect(headers(v)).toEqual(["id", "name", "email"]);

    fireEvent.click(v.getByRole("button", { name: "Columns" }));
    fireEvent.click(v.getByRole("checkbox", { name: "name" }));
    expect(headers(v)).toEqual(["id", "email"]);
    fireEvent.click(v.getByRole("button", { name: "Move email left" }));
    fireEvent.click(v.getByRole("button", { name: "Move email left" }));
    expect(headers(v)).toEqual(["email", "id"]);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(v.queryByRole("dialog", { name: "Columns" })).toBeNull();

    // Edit the first grid column: it is `email`, not `id`.
    fireEvent.doubleClick(cells(v, 0)[0]);
    const input = v.container.querySelector(".dg-cell.editing textarea, .dg-cell.editing input") as HTMLInputElement;
    expect(input.value).toBe("ann@x.io");
    fireEvent.change(input, { target: { value: "ann@y.io" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(cells(v, 0)[0].classList.contains("edited")).toBe(true);
    expect(cells(v, 0)[1].classList.contains("edited")).toBe(false);

    // Row details still show every column.
    fireEvent.click(cells(v, 0)[1]);
    fireEvent.keyDown(window, { key: "i", metaKey: true });
    expect(v.container.querySelector(".inspector")?.textContent).toContain("name");

    // Header menu hides too; the layout comes back after a remount (memory only).
    fireEvent.contextMenu(v.container.querySelectorAll(".dg-th")[1]);
    fireEvent.click(v.getByRole("menuitem", { name: "Hide column" }));
    expect(headers(v)).toEqual(["email"]);
    cleanup();
    const again = await mount(client);
    expect(headers(again)).toEqual(["email"]);
  });

  it("Copy row as SQL INSERT leaves a new row's unset columns to their defaults", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const v = await mount(setup());
    fireEvent.click(v.getByRole("button", { name: "Add row" }));
    fireEvent.doubleClick(cells(v, 0)[1]);
    const input = v.container.querySelector(".dg-cell.editing textarea, .dg-cell.editing input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Bo" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.contextMenu(cells(v, 0)[1]);
    await act(async () => fireEvent.click(v.getByRole("menuitem", { name: "Copy row as SQL INSERT" })));
    expect(writeText).toHaveBeenCalledWith(`INSERT INTO "public"."users" ("name") VALUES\n('Bo');\n`);
    // A loaded row keeps every column, NULLs included.
    fireEvent.contextMenu(cells(v, 1)[0]);
    await act(async () => fireEvent.click(v.getByRole("menuitem", { name: "Copy row as SQL INSERT" })));
    expect(writeText).toHaveBeenLastCalledWith(`INSERT INTO "public"."users" ("id", "name", "email") VALUES\n('1', 'Ann', 'ann@x.io');\n`);
  });
});

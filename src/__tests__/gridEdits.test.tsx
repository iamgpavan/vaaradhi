// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
// jsdom has no layout: render every row.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, i) => ({ key: i, index: i, start: i * 28 })),
    getTotalSize: () => count * 28,
  }),
}));

import { TableDoc } from "../pg/TableDoc";
import { SessionClient } from "../session";
import type { SessionInfo } from "../api";
import { changeCount, EMPTY_STAGED, looksClipped, previewSql, stageUpdate, toEdits, toggleDelete, addInsert } from "../grid/edits";

const info = (readOnly = false): SessionInfo => ({ sessionId: "s1", engine: "postgres", server: "PostgreSQL 16", database: "app", readOnly });
const long = "x".repeat(10_000) + "…";
let rows: (string | null)[][];
const calls = (op: string) => invoke.mock.calls.filter(([c, a]) => c === "session_call" && a.op.op === op).map(([, a]) => a.op);

function backend(cmd: string, a?: { op: { op: string } }) {
  if (cmd !== "session_call") return Promise.resolve(undefined);
  switch (a!.op.op) {
    case "tableRows":
      return Promise.resolve({ columns: [{ name: "id", type: "integer" }, { name: "name", type: "text" }, { name: "bio", type: "text" }], rows, total: rows.length, estimated: false, elapsedMs: 1 });
    case "tableStructure":
      return Promise.resolve({ columns: [{ name: "id", primaryKey: true }, { name: "name", primaryKey: false }, { name: "bio", primaryKey: false }] });
    case "applyEdits":
      return Promise.resolve({ updated: 1, deleted: 0, inserted: 0 });
  }
  return Promise.resolve([]);
}

const mount = async (readOnly = false) => {
  let v!: ReturnType<typeof render>;
  await act(async () => {
    v = render(<TableDoc client={new SessionClient(info(readOnly), "p1", () => {})} schema="public" table="users" active />);
  });
  return v;
};
const cellAt = (v: ReturnType<typeof render>, r: number, c: number) => v.container.querySelectorAll(".dg-row")[r].querySelectorAll(".dg-cell:not(.dg-num)")[c] as HTMLElement;

describe("staged edits model", () => {
  it("drops a change set back to the original value and builds keyed edits", () => {
    let s = stageUpdate(EMPTY_STAGED, 0, "name", "Z", "a");
    expect(changeCount(s)).toBe(1);
    expect(changeCount(stageUpdate(s, 0, "name", "a", "a"))).toBe(0);
    s = toggleDelete(addInsert(s, { name: "new" }), 1);
    const edits = toEdits(s, ["id", "name"], [["1", "a"], ["2", "b"]], ["id"]);
    expect(edits).toEqual([
      { kind: "update", key: { id: "1" }, set: { name: "Z" } },
      { kind: "delete", key: { id: "2" } },
      { kind: "insert", values: { name: "new" } },
    ]);
    expect(previewSql("postgres", "public", "t", edits)).toContain(`UPDATE "public"."t" SET "name" = 'Z' WHERE "id" = '1';`);
  });
  it("treats values cut at the cell limit as clipped", () => {
    expect(looksClipped(long)).toBe(true);
    expect(looksClipped("short…")).toBe(false);
  });
});

describe("table grid editing", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    invoke.mockImplementation(backend);
    rows = [["1", "a", null], ["2", "b", long]];
  });

  it("multi-line values keep their newlines; Shift+Enter adds one, Enter commits", async () => {
    rows = [["1", "line one\nline two", null]];
    const v = await mount();
    fireEvent.doubleClick(cellAt(v, 0, 1));
    const input = v.getByRole("textbox", { name: "Edit name" }) as HTMLTextAreaElement;
    expect(input.value).toBe("line one\nline two");
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    fireEvent.change(input, { target: { value: "line one\nline two\nthree" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: /Save/ }));
    });
    const sent = calls("applyEdits").slice(-1)[0] as { edits: { set: Record<string, string> }[] } | undefined;
    expect(sent?.edits[0].set.name).toBe("line one\nline two\nthree");
  });

  it("⌘R reloads the rows (and is not left to reload the window)", async () => {
    await mount();
    const before = calls("tableRows").length;
    const ev = new KeyboardEvent("keydown", { key: "r", metaKey: true, cancelable: true });
    await act(async () => {
      window.dispatchEvent(ev);
    });
    expect(ev.defaultPrevented).toBe(true);
    expect(calls("tableRows").length).toBe(before + 1);
  });

  it("double-click edits a cell; Save sends one keyed update", async () => {
    const v = await mount();
    fireEvent.doubleClick(cellAt(v, 0, 1));
    const input = v.getByRole("textbox", { name: "Edit name" });
    fireEvent.change(input, { target: { value: "Z" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(cellAt(v, 0, 1).classList.contains("edited")).toBe(true);
    expect(v.getByText(/1 unsaved change/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: /Save/ }));
    });
    expect(calls("applyEdits")).toEqual([{ op: "applyEdits", schema: "public", table: "users", edits: [{ kind: "update", key: { id: "1" }, set: { name: "Z" } }] }]);
    expect(calls("tableRows")).toHaveLength(2); // reloaded after save
    expect(v.getByText("Saved · 1 updated")).toBeTruthy();
    expect(v.container.querySelectorAll(".dg-row")[0].classList.contains("flash")).toBe(true);
  });

  it("opening the editor on NULL and leaving it unchanged stages nothing", async () => {
    const v = await mount();
    fireEvent.doubleClick(cellAt(v, 0, 2));
    fireEvent.keyDown(v.getByRole("textbox", { name: "Edit bio" }), { key: "Enter" });
    expect(v.queryByText(/unsaved change/)).toBeNull();
  });

  it("clipped values and read-only sessions can't be edited", async () => {
    let v = await mount();
    fireEvent.doubleClick(cellAt(v, 1, 2));
    expect(v.queryByRole("textbox", { name: "Edit bio" })).toBeNull();
    cleanup();
    v = await mount(true);
    fireEvent.doubleClick(cellAt(v, 0, 1));
    expect(v.queryByRole("textbox", { name: "Edit name" })).toBeNull();
    expect(v.queryByRole("button", { name: "Add row" })).toBeNull();
  });

  it("deleting asks for confirmation with the SQL, and paging asks before discarding", async () => {
    const v = await mount();
    fireEvent.click(v.container.querySelectorAll(".dg-row")[1]);
    fireEvent.keyDown(v.container.querySelector(".dg")!, { key: "Delete" });
    expect(v.container.querySelectorAll(".dg-row")[1].classList.contains("deleted")).toBe(true);
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: /Save/ }));
    });
    expect(v.getByRole("alertdialog").textContent).toContain(`DELETE FROM "public"."users" WHERE "id" = '2';`);
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: "Cancel" }));
    });
    expect(calls("applyEdits")).toHaveLength(0);
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: "Refresh" }));
    });
    expect(v.getByRole("alertdialog").textContent).toContain("Discard 1 unsaved change");
  });

  it("Add row stages a new row; unset columns are left to their defaults", async () => {
    const v = await mount();
    fireEvent.click(v.getByRole("button", { name: "Add row" }));
    expect(v.container.querySelectorAll(".dg-row")[0].classList.contains("inserted")).toBe(true);
    expect(cellAt(v, 0, 0).classList.contains("default")).toBe(true);
    // The new row is selected, so the inspector shows it too; edit in the grid.
    fireEvent.doubleClick(cellAt(v, 0, 1));
    const input = v.container.querySelector<HTMLInputElement>(".dg-input")!;
    fireEvent.change(input, { target: { value: "new" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: /Save/ }));
    });
    expect(calls("applyEdits")[0].edits).toEqual([{ kind: "insert", values: { name: "new" } }]);
  });

  it("selecting a row does not resize the grid; the row panel opens only from its toggle", async () => {
    localStorage.clear();
    const v = await mount();
    fireEvent.click(v.container.querySelectorAll(".dg-row")[0]);
    expect(v.container.querySelector(".inspector")).toBeNull();
    // Clicking the row number opens it.
    fireEvent.click(v.container.querySelectorAll(".dg-row")[1].querySelector(".dg-num")!);
    expect(v.container.querySelector(".inspector")?.textContent).toContain("name");
    fireEvent.click(v.getByRole("button", { name: "Close inspector" }));
    expect(v.container.querySelector(".inspector")).toBeNull();
    fireEvent.click(v.getByRole("button", { name: "Row details" }));
    expect(v.container.querySelector(".inspector")?.textContent).toContain("name");
    fireEvent.doubleClick(cellAt(v, 0, 1));
    expect(cellAt(v, 0, 1).classList.contains("editing")).toBe(true);
  });
});

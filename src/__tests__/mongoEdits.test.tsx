// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, i) => ({ key: i, index: i, start: i * 28 })),
    getTotalSize: () => count * 28,
  }),
}));
import { EMPTY_MONGO, stageDocument, stageField, toMongoEdits, typedFromText } from "../mongo/edits";
import { Documents } from "../workspace/MongoWorkspace";
import type { SessionClient } from "../session";

afterEach(() => cleanup());

const oid = { $oid: "5f8702f9c1723edc6ce280f0" };

describe("mongo edit model", () => {
  it("keeps each field's type when parsing typed text", () => {
    expect(typedFromText("42", 1)).toEqual({ ok: true, value: 42 });
    expect(typedFromText("x", 1).ok).toBe(false);
    expect(typedFromText("12", { $numberLong: "1" })).toEqual({ ok: true, value: { $numberLong: "12" } });
    expect(typedFromText("false", true)).toEqual({ ok: true, value: false });
    expect(typedFromText("2024-01-02", { $date: "2020-01-01T00:00:00Z" })).toEqual({ ok: true, value: { $date: "2024-01-02T00:00:00Z" } });
    expect(typedFromText("007", "abc")).toEqual({ ok: true, value: "007" });
    expect(typedFromText("7", null)).toEqual({ ok: true, value: 7 });
    expect(typedFromText("x", { a: 1 }).ok).toBe(false);
  });

  it("diffs against the loaded document and sends compare-and-set expectations", () => {
    const loaded = { _id: oid, name: "a", n: 1, old: "x" };
    let s = stageField(EMPTY_MONGO, 0, "n", 2, loaded);
    expect(stageField(s, 0, "n", 1, loaded)).toEqual(EMPTY_MONGO);
    s = stageDocument(EMPTY_MONGO, 0, { _id: oid, name: "a", n: 5, added: true }, loaded);
    expect(toMongoEdits(s, [loaded])).toEqual([{ kind: "update", id: oid, set: { n: 5, added: true }, unset: ["old"], expect: { n: 1, old: "x" }, missing: ["added"] }]);
  });
});

describe("mongo editing UI", () => {
  const mount = (readOnly = false, layout: "table" | "tree" = "table", extra: { active?: boolean; onDirtyChange?: (d: boolean) => void } = {}) => {
    const call = vi.fn(async (req: { op: string }) => {
      if (req.op === "find") return { documents: [{ _id: oid, name: "a", n: 1 }, { _id: 2, name: "b", tags: ["x"] }], total: 2, elapsedMs: 1 };
      if (req.op === "applyEdits") return { updated: 1, deleted: 0, inserted: 0, atomic: true };
      return [];
    });
    const client = { call, drafts: new Map(), cancel: vi.fn(), readOnly } as unknown as SessionClient;
    const v = render(<Documents client={client} target={{ db: "app", collection: "loans" }} types={{}} layout={layout} {...extra} />);
    const edits = () => call.mock.calls.map(([r]) => r as { op: string; edits?: unknown }).filter((r) => r.op === "applyEdits");
    return { v, edits };
  };
  const cell = (v: ReturnType<typeof render>, r: number, col: string) => {
    const heads = [...v.container.querySelectorAll(".dg-th .dg-th-name")].map((h) => h.textContent);
    return v.container.querySelectorAll(".dg-row")[r].querySelectorAll(".dg-cell:not(.dg-num)")[heads.indexOf(col)] as HTMLElement;
  };

  it("double-click edits a field keeping its type; Save sends an _id-keyed update", async () => {
    const { v, edits } = mount();
    await waitFor(() => expect(v.container.querySelector(".dg-row")).toBeTruthy());
    expect(cell(v, 0, "_id").classList.contains("editable")).toBe(false);
    expect(cell(v, 1, "tags").classList.contains("editable")).toBe(false);
    fireEvent.doubleClick(cell(v, 0, "n"));
    const input = v.container.querySelector<HTMLInputElement>(".dg-input")!;
    fireEvent.change(input, { target: { value: "7" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(cell(v, 0, "n").classList.contains("edited")).toBe(true);
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: /Save/ }));
    });
    expect(edits()).toEqual([{ op: "applyEdits", db: "app", collection: "loans", edits: [{ kind: "update", id: oid, set: { n: 7 }, unset: [], expect: { n: 1 }, missing: [] }] }]);
    expect(v.getByText(/Saved · 1 updated/)).toBeTruthy();
  });

  it("⌘S saves only in the visible tab and reports staged changes", async () => {
    const dirty = vi.fn();
    const { v, edits } = mount(false, "table", { active: false, onDirtyChange: dirty });
    await waitFor(() => expect(v.container.querySelector(".dg-row")).toBeTruthy());
    fireEvent.doubleClick(cell(v, 0, "n"));
    const input = v.container.querySelector<HTMLInputElement>(".dg-input")!;
    fireEvent.change(input, { target: { value: "7" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(dirty).toHaveBeenLastCalledWith(true);
    await act(async () => {
      fireEvent.keyDown(window, { key: "s", metaKey: true });
    });
    expect(edits()).toEqual([]);
  });

  it("a wrong type is refused with a message instead of being staged", async () => {
    const { v } = mount();
    await waitFor(() => expect(v.container.querySelector(".dg-row")).toBeTruthy());
    fireEvent.doubleClick(cell(v, 0, "n"));
    const input = v.container.querySelector<HTMLInputElement>(".dg-input")!;
    fireEvent.change(input, { target: { value: "seven" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(v.getByText("n: Not a number")).toBeTruthy();
    expect(v.queryByText(/unsaved change/)).toBeNull();
  });

  it("read-only sessions get no editors", async () => {
    const { v } = mount(true);
    await waitFor(() => expect(v.container.querySelector(".dg-row")).toBeTruthy());
    expect(cell(v, 0, "n").classList.contains("editable")).toBe(false);
    expect(v.queryByRole("button", { name: "Add document" })).toBeNull();
  });

  it("cards: Edit opens the document editor; Delete asks with the command before saving", async () => {
    const { v, edits } = mount(false, "tree");
    await waitFor(() => expect(v.container.querySelector(".tree-card")).toBeTruthy());
    fireEvent.click(v.getAllByRole("button", { name: "Edit" })[0]);
    const text = v.getByRole("textbox", { name: "Document" });
    fireEvent.change(text, { target: { value: "{ _id: ObjectId('5f8702f9c1723edc6ce280f0'), name: 'A' }" } });
    fireEvent.click(v.getByRole("button", { name: /Apply/ }));
    expect(v.container.querySelectorAll(".tree-card")[0].classList.contains("edited")).toBe(true);
    // Changing _id is refused in the editor.
    fireEvent.click(v.getAllByRole("button", { name: "Edit" })[1]);
    fireEvent.change(v.getByRole("textbox", { name: "Document" }), { target: { value: "{ _id: 3 }" } });
    expect(v.getByText(/_id can't be changed/)).toBeTruthy();
    fireEvent.click(v.getByRole("button", { name: "Cancel" }));

    fireEvent.click(v.getAllByRole("button", { name: "Delete" })[1]);
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: /Save ⌘S/ }));
    });
    expect(v.getByRole("alertdialog").textContent).toContain('db.loans.deleteOne({ _id: 2 })');
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: "Save" }));
    });
    expect(edits()[0].edits).toEqual([
      { kind: "update", id: oid, set: { name: "A" }, unset: ["n"], expect: { name: "a", n: 1 }, missing: [] },
      { kind: "delete", id: 2 },
    ]);
  });
});

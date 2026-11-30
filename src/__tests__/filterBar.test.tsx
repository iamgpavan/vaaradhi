// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FilterBar } from "../pg/FilterBar";
import { EMPTY_FILTER_STATE, type FilterState } from "../pg/filters";

const columns = [
  { name: "id", type: "integer" },
  { name: "name", type: "text" },
  { name: "active", type: "boolean" },
];

describe("FilterBar", () => {
  beforeEach(() => cleanup());

  it("collapses applied filters into chips and removes one with its ×", () => {
    const onApply = vi.fn();
    const r = render(<FilterBar columns={columns} onApply={onApply} />);
    fireEvent.click(r.getByRole("button", { name: /filter/i }));
    // The first column is an integer, so the default operator is '='.
    expect((r.getByLabelText("Operator") as HTMLSelectElement).value).toBe("eq");
    fireEvent.change(r.getByLabelText("Value"), { target: { value: "7" } });
    fireEvent.keyDown(r.getByLabelText("Value"), { key: "Enter" });
    expect(onApply).toHaveBeenLastCalledWith({ any: false, raw: undefined, filters: [{ column: "id", op: "eq", value: "7" }] });
    // Editor closed, chip shown.
    expect(r.queryByLabelText("Value")).toBeNull();
    expect(r.getByText("id = 7")).toBeTruthy();
    fireEvent.click(r.getByLabelText("Remove filter id = 7"));
    expect(onApply).toHaveBeenLastCalledWith({ any: false, raw: undefined, filters: [] });
    expect(r.queryByText("id = 7")).toBeNull();
  });

  it("removing a chip uses the applied filters, not edits closed without applying", () => {
    const onApply = vi.fn();
    const applied = { any: false, filters: [{ column: "id", op: "eq" as const, value: "1" }, { column: "name", op: "contains" as const, value: "x" }] };
    const state: FilterState = {
      // The editor holds an edit (id = 5) and an extra row that were never applied.
      rows: [
        { id: "a", column: "id", op: "eq", value: "5", value2: "" },
        { id: "b", column: "name", op: "contains", value: "x", value2: "" },
        { id: "c", column: "name", op: "eq", value: "zzz", value2: "" },
      ],
      any: false,
      raw: "",
      showRaw: false,
      applied,
    };
    const r = render(<FilterBar columns={columns} onApply={onApply} state={state} />);
    fireEvent.click(r.getByLabelText("Remove filter name contains x"));
    expect(onApply).toHaveBeenLastCalledWith({ any: false, filters: [{ column: "id", op: "eq", value: "1" }] });
    expect(r.getByText("id = 1")).toBeTruthy();
  });

  it("restores its state after a remount and reports changes", () => {
    let saved: FilterState = EMPTY_FILTER_STATE;
    const onState = (s: FilterState) => (saved = s);
    const r = render(<FilterBar columns={columns} onApply={() => {}} onStateChange={onState} />);
    fireEvent.click(r.getByRole("button", { name: /filter/i }));
    fireEvent.change(r.getByLabelText("Value"), { target: { value: "42" } });
    fireEvent.keyDown(r.getByLabelText("Value"), { key: "Enter" });
    r.unmount();
    const again = render(<FilterBar columns={columns} onApply={() => {}} state={saved} />);
    expect(again.getByText("id = 42")).toBeTruthy();
  });

  it("switches operators to fit the picked column and Escape closes the editor", () => {
    const r = render(<FilterBar columns={columns} onApply={() => {}} />);
    fireEvent.click(r.getByRole("button", { name: /filter/i }));
    fireEvent.click(r.getByLabelText("Column"));
    fireEvent.change(r.getByLabelText("Find column"), { target: { value: "nam" } });
    fireEvent.keyDown(r.getByLabelText("Find column"), { key: "Enter" });
    expect((r.getByLabelText("Operator") as HTMLSelectElement).value).toBe("contains");
    fireEvent.keyDown(r.getByLabelText("Value"), { key: "Escape" });
    expect(r.queryByLabelText("Operator")).toBeNull();
  });

  it("refuses to apply a value that does not fit the column type", () => {
    const onApply = vi.fn();
    const cols = [{ name: "ref", type: "uuid" }];
    const r = render(<FilterBar columns={cols} onApply={onApply} />);
    fireEvent.click(r.getByRole("button", { name: /filter/i }));
    fireEvent.change(r.getByLabelText("Value"), { target: { value: "2220" } });
    expect(r.getByRole("alert").textContent).toBe('"2220" is not a uuid');
    fireEvent.keyDown(r.getByLabelText("Value"), { key: "Enter" });
    expect(onApply).not.toHaveBeenCalled();
    fireEvent.change(r.getByLabelText("Value"), { target: { value: "a00a77fd-9a6b-4fda-9771-41722df07793" } });
    expect(r.queryByRole("alert")).toBeNull();
    fireEvent.keyDown(r.getByLabelText("Value"), { key: "Enter" });
    expect(onApply).toHaveBeenCalledTimes(1);
  });

  it("reopens on a load error and hides it once the conditions are edited", () => {
    const onApply = vi.fn();
    const r = render(<FilterBar columns={columns} onApply={onApply} />);
    fireEvent.click(r.getByRole("button", { name: /filter/i }));
    fireEvent.change(r.getByLabelText("Value"), { target: { value: "7" } });
    fireEvent.keyDown(r.getByLabelText("Value"), { key: "Enter" });
    expect(r.queryByLabelText("Value")).toBeNull();
    r.rerender(<FilterBar columns={columns} onApply={onApply} error="boom from server" />);
    expect(r.getByRole("alert").textContent).toBe("boom from server");
    fireEvent.change(r.getByLabelText("Value"), { target: { value: "8" } });
    expect(r.queryByRole("alert")).toBeNull();
  });
});

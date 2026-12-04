// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, i) => ({ key: i, index: i, start: i * 28 })),
    getTotalSize: () => count * 28,
    scrollToIndex: () => {},
  }),
}));
import { DataGrid, type ColumnWidths } from "../grid/DataGrid";

afterEach(() => cleanup());

const cols = [{ name: "id" }, { name: "id" }, { name: "name" }];
const rows = [
  ["1", "10", "a"],
  ["2", "20", "b"],
  ["3", "30", "c"],
];

describe("DataGrid keyboard and widths", () => {
  it("is an ARIA grid and arrow keys move the focused cell", () => {
    const onSelect = vi.fn();
    const v = render(<DataGrid columns={cols} rows={rows} onSelect={onSelect} />);
    const grid = v.getByRole("grid");
    expect(grid.getAttribute("aria-rowcount")).toBe("4");
    expect(v.getAllByRole("columnheader")).toHaveLength(3);
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "ArrowRight" });
    expect(onSelect).toHaveBeenLastCalledWith(1);
    const focused = () => v.container.querySelector(".dg-cell.focus")?.textContent;
    expect(focused()).toBe("20");
    fireEvent.keyDown(grid, { key: "End" });
    expect(focused()).toBe("b");
    fireEvent.keyDown(grid, { key: "End", metaKey: true });
    expect(focused()).toBe("c");
    fireEvent.keyDown(grid, { key: "Home", metaKey: true });
    expect(focused()).toBe("1");
  });

  it("columns with the same name keep separate widths", () => {
    let saved: ColumnWidths = {};
    const v = render(<DataGrid columns={cols} rows={rows} widths={saved} onWidths={(w) => (saved = w)} />);
    const handles = v.getAllByRole("separator");
    fireEvent.keyDown(handles[1], { key: "ArrowRight", shiftKey: true });
    expect(Object.keys(saved)).toEqual(["id#1"]);
  });
});

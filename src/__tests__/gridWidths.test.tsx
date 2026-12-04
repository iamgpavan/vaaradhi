// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, i) => ({ key: i, index: i, start: i * 28 })),
    getTotalSize: () => count * 28,
  }),
}));

import { DataGrid, type ColumnWidths } from "../grid/DataGrid";

afterEach(() => cleanup());

const columns = [{ name: "id", type: "integer" }, { name: "note", type: "text" }];
const page = (note: string) => [["1", note], ["2", "x"]];
const headWidth = (v: ReturnType<typeof render>, i: number) => (v.container.querySelectorAll<HTMLElement>(".dg-th")[i]).style.width;

describe("grid column widths", () => {
  it("never shrink when the next page has shorter values", () => {
    const v = render(<DataGrid columns={columns} rows={page("a fairly long note on the first page")} />);
    const first = headWidth(v, 1);
    v.rerender(<DataGrid columns={columns} rows={page("short")} />);
    expect(headWidth(v, 1)).toBe(first);
  });

  it("uses widths kept by the caller, and the header menu fits or resets them", async () => {
    let kept: ColumnWidths = { note: 333 };
    function Host() {
      const [w, setW] = useState<ColumnWidths>(kept);
      return <DataGrid columns={columns} rows={page("short")} widths={w} onWidths={(n) => ((kept = n), setW(n))} />;
    }
    const v = render(<Host />);
    expect(headWidth(v, 1)).toBe("333px");

    const menu = async (label: string) => {
      fireEvent.contextMenu(v.container.querySelectorAll(".dg-th")[1]);
      await act(async () => fireEvent.click(v.getByRole("menuitem", { name: label })));
    };
    await menu("Fit column");
    expect(kept.note).toBeLessThan(333);
    expect(headWidth(v, 1)).toBe(`${kept.note}px`);

    await menu("Reset widths");
    expect(kept).toEqual({});
  });

  it("forgets manual widths on remount unless the caller keeps them", () => {
    const v = render(<DataGrid columns={columns} rows={page("short")} />);
    const auto = headWidth(v, 1);
    v.unmount();
    const again = render(<DataGrid columns={columns} rows={page("short")} widths={{ note: 250 }} onWidths={() => {}} />);
    expect(headWidth(again, 1)).toBe("250px");
    expect(auto).not.toBe("250px");
  });
});

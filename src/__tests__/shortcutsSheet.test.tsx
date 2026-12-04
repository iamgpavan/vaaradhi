// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShortcutsSheet, SHORTCUTS } from "../ShortcutsSheet";

afterEach(() => cleanup());

describe("ShortcutsSheet", () => {
  it("lists every shortcut and closes on Escape", () => {
    const onClose = vi.fn();
    const v = render(<ShortcutsSheet onClose={onClose} />);
    expect(v.getByRole("dialog").getAttribute("aria-modal")).toBe("true");
    for (const g of SHORTCUTS) for (const [, what] of g.items) expect(v.getByText(what)).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});

import { TabStrip, tabFocus } from "../TabStrip";

describe("TabStrip", () => {
  it("moves between tabs with arrow keys, only the active tab in Tab order", () => {
    const onActivate = vi.fn();
    const ids = ["a", "b", "c"];
    const v = render(
      <TabStrip ids={ids} active="a" labelOf={(id) => id} onActivate={onActivate}>
        {ids.map((id) => (
          <div key={id} role="tab" aria-selected={id === "a"} {...tabFocus(id === "a")}>
            {id}
          </div>
        ))}
      </TabStrip>,
    );
    const tabs = v.getAllByRole("tab");
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1]);
    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: "ArrowLeft" });
    expect(onActivate).toHaveBeenLastCalledWith("c");
    expect(document.activeElement).toBe(tabs[2]);
    fireEvent.keyDown(tabs[2], { key: "Home" });
    expect(onActivate).toHaveBeenLastCalledWith("a");
  });
});

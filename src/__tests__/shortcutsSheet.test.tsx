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

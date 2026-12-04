// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextMenu } from "../ContextMenu";

afterEach(() => cleanup());

describe("ContextMenu", () => {
  it("stays on screen near the top edge and gives focus back on close", () => {
    Object.defineProperty(window, "innerHeight", { value: 300, configurable: true });
    const owner = document.createElement("button");
    document.body.appendChild(owner);
    owner.focus();
    const items = Array.from({ length: 12 }, (_, i) => ({ label: `Item ${i}`, onSelect: () => {} }));
    const v = render(<ContextMenu x={50} y={40} items={items} onClose={() => {}} />);
    const menu = v.getByRole("menu");
    expect(parseFloat(menu.style.top)).toBeGreaterThanOrEqual(8);
    expect(document.activeElement?.textContent).toBe("Item 0");
    v.unmount();
    expect(document.activeElement).toBe(owner);
    owner.remove();
  });

  it("Escape closes the menu without reaching other handlers", () => {
    const onClose = vi.fn();
    const other = vi.fn();
    window.addEventListener("keydown", other);
    render(<ContextMenu x={10} y={10} items={[{ label: "A", onSelect: () => {} }]} onClose={onClose} />);
    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalled();
    expect(other).not.toHaveBeenCalled();
    window.removeEventListener("keydown", other);
  });
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Splitter } from "../Splitter";
import { usePaneWidth } from "../pane";

const PANE = { key: "test", initial: 300, min: 200, max: 400 };

function Harness() {
  const pane = usePaneWidth(PANE);
  return (
    <div style={pane.columns} data-testid="box">
      <Splitter state={pane} label="Resize" />
    </div>
  );
}

describe("pane splitter", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });
  });
  afterEach(cleanup);

  it("resizes with the keyboard within limits, remembers the width, and resets on double-click", () => {
    const view = render(<Harness />);
    const sep = view.getByRole("separator");
    const width = () => (view.getByTestId("box") as HTMLElement).style.gridTemplateColumns;
    expect(width()).toMatch(/^300px minmax\(0(px)?, 1fr\)$/);

    fireEvent.keyDown(sep, { key: "ArrowRight" });
    expect(width()).toMatch(/^316px minmax\(0(px)?, 1fr\)$/);
    fireEvent.keyDown(sep, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(sep, { key: "ArrowRight", shiftKey: true });
    expect(width()).toMatch(/^400px minmax\(0(px)?, 1fr\)$/); // clamped to max
    expect(localStorage.getItem("vaaradhi.pane.test")).toBe("400");

    // A fresh mount starts from the remembered width.
    cleanup();
    const again = render(<Harness />);
    expect((again.getByTestId("box") as HTMLElement).style.gridTemplateColumns).toMatch(/^400px minmax\(0(px)?, 1fr\)$/);
    act(() => {
      fireEvent.doubleClick(again.getByRole("separator"));
    });
    expect((again.getByTestId("box") as HTMLElement).style.gridTemplateColumns).toMatch(/^300px minmax\(0(px)?, 1fr\)$/);
  });

  it("follows a pointer drag and commits on release", () => {
    const view = render(<Harness />);
    const sep = view.getByRole("separator");
    fireEvent.pointerDown(sep, { button: 0, clientX: 100, pointerId: 1 });
    expect(document.body.classList.contains("resizing")).toBe(true);
    fireEvent.pointerMove(sep, { clientX: 150, pointerId: 1 });
    expect((view.getByTestId("box") as HTMLElement).style.gridTemplateColumns).toMatch(/^350px minmax\(0(px)?, 1fr\)$/);
    fireEvent.pointerUp(sep, { clientX: 150, pointerId: 1 });
    expect(document.body.classList.contains("resizing")).toBe(false);
    expect(localStorage.getItem("vaaradhi.pane.test")).toBe("350");
  });
});

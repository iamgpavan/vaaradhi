import type { KeyboardEvent, PointerEvent } from "react";
import { clamp, type usePaneWidth } from "./pane";

/**
 * Draggable divider. Axis "x" (default) sits on the right edge of a left pane:
 * place it inside the pane container (which must be `position: relative`).
 * Axis "y" is an in-flow bar under a top pane and resizes its height.
 * Drag, arrow keys, or double-click to reset.
 */
export function Splitter({ state, label, axis = "x" }: { state: ReturnType<typeof usePaneWidth>; label: string; axis?: "x" | "y" }) {
  const { width, setWidth, commit, pane } = state;
  const y = axis === "y";

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture?.(e.pointerId);
    const x0 = y ? e.clientY : e.clientX;
    let last = width;
    document.body.classList.add("resizing");
    const move = (ev: globalThis.PointerEvent) => {
      last = clamp(width + (y ? ev.clientY : ev.clientX) - x0, pane);
      setWidth(last);
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      document.body.classList.remove("resizing");
      commit(last);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const step = e.shiftKey ? 64 : 16;
    if (e.key === (y ? "ArrowUp" : "ArrowLeft")) commit(width - step);
    else if (e.key === (y ? "ArrowDown" : "ArrowRight")) commit(width + step);
    else return;
    e.preventDefault();
  };

  return (
    <div
      className={y ? "splitter-y" : "splitter"}
      role="separator"
      aria-orientation={y ? "horizontal" : "vertical"}
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={pane.min}
      aria-valuemax={pane.max}
      tabIndex={0}
      style={y ? undefined : { left: width }}
      title="Drag to resize · double-click to reset"
      onPointerDown={onPointerDown}
      onDoubleClick={() => commit(pane.initial)}
      onKeyDown={onKeyDown}
    />
  );
}

import type { KeyboardEvent, PointerEvent } from "react";
import { clamp, type usePaneWidth } from "./pane";

/**
 * Draggable divider on the right edge of a left pane. Place it inside the
 * pane container (which must be `position: relative`). Drag, arrow keys, or
 * double-click to reset.
 */
export function Splitter({ state, label }: { state: ReturnType<typeof usePaneWidth>; label: string }) {
  const { width, setWidth, commit, pane } = state;

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture?.(e.pointerId);
    const x0 = e.clientX;
    let last = width;
    document.body.classList.add("resizing");
    const move = (ev: globalThis.PointerEvent) => {
      last = clamp(width + ev.clientX - x0, pane);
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
    if (e.key === "ArrowLeft") commit(width - step);
    else if (e.key === "ArrowRight") commit(width + step);
    else return;
    e.preventDefault();
  };

  return (
    <div
      className="splitter"
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={pane.min}
      aria-valuemax={pane.max}
      tabIndex={0}
      style={{ left: width }}
      title="Drag to resize · double-click to reset"
      onPointerDown={onPointerDown}
      onDoubleClick={() => commit(pane.initial)}
      onKeyDown={onKeyDown}
    />
  );
}

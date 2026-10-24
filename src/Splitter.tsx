import { useCallback, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";

interface Pane {
  /** Remembered per key, e.g. "home" or "sidebar". */
  key: string;
  initial: number;
  min: number;
  max: number;
}

const storeKey = (k: string) => `vaaradhi.pane.${k}`;
const clamp = (v: number, p: Pane) => Math.round(Math.min(p.max, Math.max(p.min, v)));

function load(p: Pane): number {
  try {
    const v = Number(localStorage.getItem(storeKey(p.key)));
    return v >= p.min && v <= p.max ? v : p.initial;
  } catch {
    return p.initial;
  }
}

/** Width of a resizable left pane, remembered across sessions. */
export function usePaneWidth(pane: Pane) {
  const [width, setWidth] = useState(() => load(pane));
  const commit = useCallback(
    (v: number) => {
      const w = clamp(v, pane);
      setWidth(w);
      try {
        localStorage.setItem(storeKey(pane.key), String(w));
      } catch {
        // Only a convenience.
      }
    },
    [pane],
  );
  /** Grid columns for a container whose first column is this pane. */
  const columns: CSSProperties = { gridTemplateColumns: `${width}px minmax(0, 1fr)` };
  return { width, setWidth: (v: number) => setWidth(clamp(v, pane)), commit, columns, pane };
}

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

export const PANES = {
  home: { key: "home", initial: 400, min: 280, max: 680 },
  sidebar: { key: "sidebar", initial: 260, min: 180, max: 560 },
} satisfies Record<string, Pane>;

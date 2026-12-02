import { useCallback, useState, type CSSProperties } from "react";

export interface Pane {
  /** Remembered per key, e.g. "home" or "sidebar". */
  key: string;
  initial: number;
  min: number;
  max: number;
}

const storeKey = (k: string) => `vaaradhi.pane.${k}`;
export const clamp = (v: number, p: Pane) => Math.round(Math.min(p.max, Math.max(p.min, v)));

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

export const PANES = {
  home: { key: "home", initial: 400, min: 280, max: 680 },
  sidebar: { key: "sidebar", initial: 260, min: 180, max: 560 },
  /** Height of the query editor above its results. */
  queryEditor: { key: "queryEditor", initial: 240, min: 96, max: 1200 },
} satisfies Record<string, Pane>;

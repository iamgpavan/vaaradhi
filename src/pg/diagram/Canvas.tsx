import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Maximize, Minus, Plus } from "lucide-react";
import type { Box, Layout, Link, Point } from "./graph";
import { keys } from "../../platform";

interface View {
  x: number;
  y: number;
  k: number;
}
const MIN_ZOOM = 0.05;
const MAX_ZOOM = 2;
const clamp = (k: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k));
/** Pointer travel (px) after which a press is a pan, not a click. */
const DRAG = 3;

interface Props {
  layout: Layout;
  boxes: Box[];
  links: Link[];
  selected?: string;
  onSelect: (id: string | undefined) => void;
  onOpen: (box: Box) => void;
  /** Draws one box; `detail` is false when zoomed out too far to read columns. */
  renderBox: (box: Box, detail: boolean) => ReactNode;
  /** Zoom at which boxes switch to the detailed rendering. */
  detailAt?: number;
  describe: (link: Link) => string;
}

/**
 * Pan/zoom surface for a laid-out graph. Plain DOM and SVG with CSS
 * transforms: no d3, which cannot run with Tauri's frozen prototypes. Only
 * boxes near the viewport are rendered.
 */
export function Canvas({ layout, boxes, links, selected, onSelect, onOpen, renderBox, detailAt = 0.45, describe }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const drag = useRef<{ x: number; y: number; vx: number; vy: number; moved: boolean }>(undefined);
  const moved = useRef(false);

  useLayoutEffect(() => {
    const el = ref.current!;
    const ro = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fit = useCallback(() => {
    if (!size.w || !layout.width) return;
    const k = clamp(Math.min(size.w / layout.width, size.h / layout.height, 1));
    setView({ k, x: (size.w - layout.width * k) / 2, y: (size.h - layout.height * k) / 2 });
  }, [size, layout]);

  // Fit once per layout, as soon as the canvas has a size.
  const fitted = useRef<Layout>(undefined);
  useEffect(() => {
    if (size.w && fitted.current !== layout) {
      fitted.current = layout;
      fit();
    }
  }, [size, layout, fit]);

  const zoomAt = useCallback((px: number, py: number, factor: number) => {
    setView((v) => {
      const k = clamp(v.k * factor);
      const r = k / v.k;
      return { k, x: px - (px - v.x) * r, y: py - (py - v.y) * r };
    });
  }, []);

  // Pinch (ctrl+wheel on macOS) or ⌘+wheel zooms; two-finger scroll pans.
  // Registered directly: React's wheel listener is passive and cannot preventDefault.
  useEffect(() => {
    const el = ref.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.01));
      else setView((v) => ({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY }));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false };
    moved.current = false;
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved) {
      if (Math.hypot(dx, dy) < DRAG) return;
      // Capture only once it is a pan, so plain clicks still reach the boxes.
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    }
    d.moved = moved.current = true;
    setView((v) => ({ ...v, x: d.vx + dx, y: d.vy + dy }));
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = undefined;
    if (d && !d.moved && !(e.target as HTMLElement).closest(".erd-box")) onSelect(undefined);
  };

  const detail = view.k >= detailAt;
  const pos = layout.pos;

  // Boxes intersecting the viewport, plus a margin so panning doesn't pop.
  const visible = useMemo(() => {
    if (!size.w) return [];
    const m = 200 / view.k;
    const x0 = -view.x / view.k - m;
    const y0 = -view.y / view.k - m;
    const x1 = (size.w - view.x) / view.k + m;
    const y1 = (size.h - view.y) / view.k + m;
    return boxes.filter((b) => {
      const p = pos.get(b.id);
      return p && p.x + b.width > x0 && p.x < x1 && p.y + b.height > y0 && p.y < y1;
    });
  }, [boxes, pos, view, size]);

  const byId = useMemo(() => new Map(boxes.map((b) => [b.id, b])), [boxes]);
  const paths = useMemo(
    () =>
      links
        .map((l) => {
          let d = "";
          if (l.source === l.target) {
            const p = pos.get(l.source);
            const b = byId.get(l.source);
            if (p && b) d = `M${p.x + b.width},${p.y + 12} h22 v18 h-22`;
          } else {
            const pts = layout.routes.get(l.id) ?? [];
            if (pts.length) d = pts.map((pt: Point, i) => `${i ? "L" : "M"}${pt.x},${pt.y}`).join(" ");
          }
          return { l, d, hot: selected !== undefined && (l.source === selected || l.target === selected) };
        })
        .filter((p) => p.d)
        // Highlighted edges draw last, on top.
        .sort((a, b) => Number(a.hot) - Number(b.hot)),
    [links, layout, pos, byId, selected],
  );

  const center = (gx: number, gy: number) => setView((v) => ({ ...v, x: size.w / 2 - gx * v.k, y: size.h / 2 - gy * v.k }));

  return (
    <div ref={ref} className="erd-canvas" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={() => (drag.current = undefined)}>
      <div className="erd-layer" style={{ width: layout.width, height: layout.height, transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
        <svg className="erd-edges" width={layout.width} height={layout.height}>
          <defs>
            <marker id="erd-arrow" className="erd-arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto">
              <path d="M0,0 L10,5 L0,10 z" />
            </marker>
            <marker id="erd-arrow-hot" className="erd-arrow hot" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="11" markerHeight="11" markerUnits="userSpaceOnUse" orient="auto">
              <path d="M0,0 L10,5 L0,10 z" />
            </marker>
          </defs>
          {paths.map(({ l, d, hot }) => (
            <g key={l.id} className={`erd-edge${hot ? " hot" : ""}${l.edge.inferred ? " inferred" : ""}`}>
              <path d={d} className="erd-edge-line" markerEnd={`url(#${hot ? "erd-arrow-hot" : "erd-arrow"})`} vectorEffect="non-scaling-stroke" />
              {/* Wider invisible stroke: an easier hover target for the tooltip. */}
              <path d={d} className="erd-edge-hit" vectorEffect="non-scaling-stroke">
                <title>{describe(l)}</title>
              </path>
            </g>
          ))}
        </svg>
        {visible.map((b) => {
          const p = pos.get(b.id)!;
          return (
            <div
              key={b.id}
              className={`erd-box ${b.id === selected ? "selected" : ""}`}
              style={{ left: p.x, top: p.y }}
              onClick={() => !moved.current && onSelect(b.id)}
              onDoubleClick={() => onOpen(b)}
            >
              <BoxContent box={b} detail={detail} render={renderBox} />
            </div>
          );
        })}
      </div>

      <div className="erd-controls" onPointerDown={(e) => e.stopPropagation()}>
        <button className="icon-btn sm" onClick={() => zoomAt(size.w / 2, size.h / 2, 1.25)} aria-label="Zoom in" title={keys("Zoom in (⌘ + scroll)")}>
          <Plus size={13} />
        </button>
        <button className="icon-btn sm" onClick={() => zoomAt(size.w / 2, size.h / 2, 0.8)} aria-label="Zoom out" title="Zoom out">
          <Minus size={13} />
        </button>
        <button className="icon-btn sm" onClick={fit} aria-label="Fit to screen" title="Fit to screen">
          <Maximize size={12} />
        </button>
      </div>

      <Minimap layout={layout} boxes={boxes} view={view} size={size} selected={selected} onCenter={center} />
    </div>
  );
}

// Re-renders only when the box or the detail level changes, not on every pan frame.
const BoxContent = memo(function BoxContent({ box, detail, render }: { box: Box; detail: boolean; render: Props["renderBox"] }) {
  return <>{render(box, detail)}</>;
});

const MINI_W = 180;
const MINI_H = 120;

function Minimap({ layout, boxes, view, size, selected, onCenter }: { layout: Layout; boxes: Box[]; view: View; size: { w: number; h: number }; selected?: string; onCenter: (x: number, y: number) => void }) {
  const s = Math.min(MINI_W / (layout.width || 1), MINI_H / (layout.height || 1));
  const w = layout.width * s;
  const h = layout.height * s;
  const rects = useMemo(
    () =>
      boxes.map((b) => {
        const p = layout.pos.get(b.id);
        return p ? <rect key={b.id} x={p.x * s} y={p.y * s} width={b.width * s} height={b.height * s} className={b.id === selected ? "on" : undefined} /> : null;
      }),
    [boxes, layout, s, selected],
  );
  const toGraph = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    onCenter((e.clientX - r.left) / s, (e.clientY - r.top) / s);
  };
  return (
    <svg
      className="erd-minimap"
      width={w}
      height={h}
      onPointerDown={(e) => {
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        toGraph(e);
      }}
      onPointerMove={(e) => e.buttons === 1 && toGraph(e)}
      aria-label="Minimap"
    >
      {rects}
      <rect className="erd-minimap-view" x={(-view.x / view.k) * s} y={(-view.y / view.k) * s} width={(size.w / view.k) * s} height={(size.h / view.k) * s} />
    </svg>
  );
}

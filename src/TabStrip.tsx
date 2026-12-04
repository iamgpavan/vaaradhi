import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { ContextMenu } from "./ContextMenu";

/**
 * The tab row shared by SQL connections and Redis/Mongo sessions: a scrolling tablist that
 * fades on clipped sides, scrolls sideways with a plain wheel, keeps the active tab in view,
 * lists all tabs when some are hidden, and moves between tabs with ←/→ (roving focus).
 *
 * Tabs are passed as children; each should be `role="tab"` with `aria-selected` and
 * `tabIndex={selected ? 0 : -1}` (see `tabFocus`).
 */
export function TabStrip({
  ids,
  active,
  labelOf,
  onActivate,
  children,
  tools,
}: {
  ids: string[];
  active?: string;
  labelOf: (id: string) => string;
  onActivate: (id: string) => void;
  children: ReactNode;
  /** Buttons and slots after the tabs, never scrolled away. */
  tools?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [clip, setClip] = useState({ left: false, right: false });
  const [list, setList] = useState<{ x: number; y: number }>();
  const closeList = useCallback(() => setList(undefined), []);
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setClip((c) => (c.left === left && c.right === right ? c : { left, right }));
  }, []);
  useEffect(() => {
    measure();
    ref.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [ids.length, active, measure]);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key) || !ids.length) return;
    const tabs = [...(ref.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
    const at = tabs.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    e.preventDefault();
    const next = e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : (at + (e.key === "ArrowLeft" ? -1 : 1) + tabs.length) % tabs.length;
    tabs[next].focus();
    onActivate(ids[next]);
  };

  return (
    <div className="tabstrip">
      <div
        ref={ref}
        className={`tabbar${clip.left ? " clip-left" : ""}${clip.right ? " clip-right" : ""}`}
        role="tablist"
        onScroll={measure}
        onKeyDown={onKeyDown}
        onWheel={(e) => {
          // A plain mouse wheel scrolls the strip sideways.
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY;
        }}
      >
        {children}
      </div>
      <div className="tab-tools">
        {(clip.left || clip.right) && (
          <button
            className="tab-new"
            aria-label="All tabs"
            title="All tabs"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setList({ x: r.left - 160, y: r.bottom + 4 });
            }}
          >
            <ChevronDown size={13} />
          </button>
        )}
        {tools}
      </div>
      {list && (
        <ContextMenu
          x={list.x}
          y={list.y}
          title="Open tabs"
          items={ids.map((id) => ({ label: `${id === active ? "● " : ""}${labelOf(id)}`, onSelect: () => onActivate(id) }))}
          onClose={closeList}
        />
      )}
    </div>
  );
}

/** Roving tabindex for a tab: only the selected tab is in the Tab order. */
export const tabFocus = (selected: boolean) => ({ tabIndex: selected ? 0 : -1 });

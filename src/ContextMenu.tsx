import { useEffect, useRef } from "react";

export interface MenuItem {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
}

interface Props {
  x: number;
  y: number;
  title?: string;
  items: MenuItem[];
  onClose: () => void;
}

/** Plain right-click menu: a title and a list of actions. Escape or a click outside closes it. */
export function ContextMenu({ x, y, title, items, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Give focus back to whatever had it (a grid cell, a tree row) on close.
    const before = document.activeElement as HTMLElement | null;
    const away = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Escape closes the menu only, not the dialog or editor behind it.
        e.stopPropagation();
        return onClose();
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const all = [...(ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
      const i = all.indexOf(document.activeElement as HTMLButtonElement);
      all[(i + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus();
    };
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", key, true);
    ref.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    return () => {
      window.removeEventListener("mousedown", away);
      window.removeEventListener("keydown", key, true);
      // The menu is gone by now, so its focused button fell back to <body>.
      const lost = !document.activeElement || document.activeElement === document.body;
      if (before?.isConnected && lost) before.focus();
    };
  }, [onClose]);

  // Keep the whole menu on screen: clamp on every side, and scroll if it is
  // taller than the window.
  const height = items.length * 28 + 40;
  const left = Math.max(8, Math.min(x, window.innerWidth - 220));
  const top = Math.max(8, Math.min(y, window.innerHeight - height - 8));

  return (
    <div ref={ref} className="tab-menu ctx-menu" role="menu" aria-label={title ?? "Actions"} style={{ left, top, maxHeight: window.innerHeight - 16, overflowY: "auto" }}>
      {title && <div className="tab-menu-title">{title}</div>}
      {items.map((it) => (
        <button
          key={it.label}
          role="menuitem"
          className={`ctx-item${it.danger ? " danger" : ""}`}
          disabled={it.disabled}
          onClick={() => {
            onClose();
            it.onSelect();
          }}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}

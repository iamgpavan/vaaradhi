import { useEffect, useRef } from "react";
import { Keyboard, X } from "lucide-react";
import { Kbd } from "./ui";
import { keys } from "./platform";

/** Every keyboard shortcut, in one place: the ⌘/ sheet reads this list. */
export const SHORTCUTS: { group: string; items: [keys: string, what: string][] }[] = [
  {
    group: "App",
    items: [
      ["⌘N", "New connection"],
      ["⌘0", "Home"],
      ["⌘1 – ⌘9", "Switch to a connection on the rail"],
      ["⌘/", "Show this list"],
    ],
  },
  {
    group: "Tabs",
    items: [
      ["⌘T", "New tab / new query"],
      ["⌘W", "Close tab"],
      ["⌘K", "Pick a database"],
      ["⌘P", "Quick open a table (SQL)"],
    ],
  },
  {
    group: "Query editor",
    items: [
      ["⌘↵", "Run statement under cursor (or selection)"],
      ["⌘⇧↵", "Run all"],
      ["⌘E", "Explain"],
      ["⌘.", "Cancel running query"],
      ["⌘⇧F", "Format SQL"],
      ["⌘J", "Show or hide results"],
    ],
  },
  {
    group: "Grid",
    items: [
      ["↑ ↓ ← →", "Move between cells"],
      ["Home / End", "First / last column; with ⌘, first / last cell"],
      ["Page Up / Down", "Move a screen"],
      ["↵", "Edit cell (writable connections)"],
      ["⇧↵", "New line while editing"],
      ["⌘C", "Copy cell or row"],
      ["⌘I", "Row details"],
      ["⌘S", "Save staged changes"],
      ["⌘R", "Refresh table"],
      ["⌫", "Delete row (staged)"],
    ],
  },
];

export function ShortcutsSheet({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (before?.isConnected) before.focus();
    };
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} className="confirm shortcuts" role="dialog" aria-modal="true" aria-labelledby="shortcuts-title" tabIndex={-1}>
        <div className="confirm-head">
          <Keyboard size={18} />
          <h3 id="shortcuts-title">Keyboard shortcuts</h3>
          <span className="spacer" />
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={14} />
          </button>
        </div>
        <div className="shortcut-groups">
          {SHORTCUTS.map((g) => (
            <section key={g.group}>
              <h4>{g.group}</h4>
              <dl>
                {g.items.map(([k, what]) => (
                  <div key={k + what} className="shortcut-row">
                    <dt>
                      <Kbd>{k}</Kbd>
                    </dt>
                    <dd>{keys(what)}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

import { useEffect, useRef } from "react";
import { Check } from "lucide-react";
import { TAB_COLORS, type ColorChoice } from "./tabColors";

interface Props {
  x: number;
  y: number;
  /** The tab's hand-picked color; undefined means "Auto". */
  current: ColorChoice | undefined;
  onPick: (choice: ColorChoice | undefined) => void;
  onClose: () => void;
}

/** Right-click menu on a tab: Auto, None, or one of the palette colors. */
export function TabColorMenu({ x, y, current, onPick, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", key);
    ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => {
      window.removeEventListener("mousedown", away);
      window.removeEventListener("keydown", key);
    };
  }, [onClose]);

  const pick = (c: ColorChoice | undefined) => {
    onPick(c);
    onClose();
  };
  // Keep the menu on screen near the right/bottom edges.
  const left = Math.min(x, window.innerWidth - 200);
  const top = Math.min(y, window.innerHeight - 120);

  return (
    <div ref={ref} className="tab-menu" role="menu" aria-label="Tab color" style={{ left, top }}>
      <div className="tab-menu-title">Tab color</div>
      <div className="tab-menu-row">
        <button role="menuitemradio" aria-checked={current === undefined} className="tab-menu-text" onClick={() => pick(undefined)}>
          {current === undefined && <Check size={11} />} Auto
        </button>
        <button role="menuitemradio" aria-checked={current === "none"} className="tab-menu-text" onClick={() => pick("none")}>
          {current === "none" && <Check size={11} />} None
        </button>
      </div>
      <div className="tab-menu-swatches">
        {TAB_COLORS.map((c) => (
          <button
            key={c}
            role="menuitemradio"
            aria-checked={current === c}
            aria-label={c}
            title={c}
            className={`swatch ${current === c ? "on" : ""}`}
            style={{ background: `var(--tc-${c})` }}
            onClick={() => pick(c)}
          />
        ))}
      </div>
    </div>
  );
}

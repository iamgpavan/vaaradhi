import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Check, Copy } from "lucide-react";

interface Props {
  /** Text to copy; a function is called only on click (for large values). */
  text: string | (() => string);
  label?: string;
  title?: string;
  className?: string;
  size?: number;
}

/** Copies to the clipboard and shows a check for a moment. */
export function CopyButton({ text, label, title = "Copy", className, size = 12 }: Props) {
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async (e: MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(typeof text === "function" ? text() : text);
      setDone(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setDone(false), 1200);
    } catch {
      /* clipboard unavailable */
    }
  };
  return (
    <button className={className ?? (label ? "btn sm" : "icon-btn sm")} title={done ? "Copied" : title} aria-label={label ?? title} onClick={copy}>
      {done ? <Check size={size} /> : <Copy size={size} />}
      {label}
    </button>
  );
}

import type { KeyboardEvent } from "react";

interface Props {
  value: string;
  onChange: (v: string) => void;
  onRun: () => void;
  placeholder?: string;
  rows?: number;
}

/** Lightweight code editor: monospace, tab indents, ⌘↵ runs. */
export function Editor({ value, onChange, onRun, placeholder, rows }: Props) {
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      onRun();
    } else if (e.key === "Tab" && !e.shiftKey) {
      e.preventDefault();
      const t = e.currentTarget;
      const { selectionStart: s, selectionEnd: end } = t;
      const next = value.slice(0, s) + "  " + value.slice(end);
      onChange(next);
      requestAnimationFrame(() => t.setSelectionRange(s + 2, s + 2));
    }
  };
  return (
    <textarea
      className="editor"
      value={value}
      rows={rows}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={onKeyDown}
      placeholder={placeholder}
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
    />
  );
}

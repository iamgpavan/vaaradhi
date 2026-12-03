import { forwardRef, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { aliases, completionContext, KEYWORDS, statementAt, tokenize } from "./sql";
import { formatSql } from "./format";

export interface SchemaTable {
  schema: string;
  name: string;
  columns: string[];
}

export interface SqlEditorHandle {
  /** Selection if any, otherwise the statement under the cursor. */
  currentText: () => string;
  focus: () => void;
  /** Format the selection, or the statement at the cursor. False when nothing changed. */
  format: () => boolean;
  /** Insert text at the cursor (replacing any selection), undoable with ⌘Z. */
  insert: (text: string) => void;
}

interface Props {
  value: string;
  onChange: (v: string) => void;
  onRun: () => void;
  onRunAll: () => void;
  onExplain?: () => void;
  onSave?: () => void;
  schema: SchemaTable[];
  placeholder?: string;
  /** Columns always offered, e.g. the table a WHERE condition applies to. */
  columns?: { name: string; type?: string }[];
  /** Extra class, e.g. "compact" for a short inline editor. */
  className?: string;
  ariaLabel?: string;
  /** Escape with no completion menu open. */
  onEscape?: () => void;
  /** Called when text becomes selected or unselected (e.g. to label Run "Run selection"). */
  onSelectionChange?: (hasSelection: boolean) => void;
}

interface Suggestion {
  label: string;
  kind: "keyword" | "table" | "column";
  detail?: string;
}

const MAX_SUGGESTIONS = 40;

/**
 * Highlighted SQL editor: a transparent textarea over a tokenized <pre>.
 * Built in-house so it works under the strict CSP (no runtime style injection).
 */
export const SqlEditor = forwardRef<SqlEditorHandle, Props>(function SqlEditor(
  { value, onChange, onRun, onRunAll, onExplain, onSave, schema, placeholder, columns: fixedColumns, className, ariaLabel, onEscape, onSelectionChange },
  ref,
) {
  const area = useRef<HTMLTextAreaElement>(null);
  const pre = useRef<HTMLPreElement>(null);
  const caret = useRef<HTMLSpanElement>(null);
  const [cursor, setCursor] = useState(0);
  const [menu, setMenu] = useState<{ items: Suggestion[]; index: number; from: number; x: number; y: number } | null>(null);

  useImperativeHandle(ref, () => ({
    currentText: () => {
      const t = area.current;
      if (t && t.selectionEnd > t.selectionStart) return value.slice(t.selectionStart, t.selectionEnd).trim();
      return statementAt(value, t?.selectionStart ?? value.length)?.text ?? "";
    },
    focus: () => area.current?.focus(),
    format: () => formatAtCursor(),
    insert: (text: string) => {
      const t = area.current;
      const s = t?.selectionStart ?? value.length;
      const e = t?.selectionEnd ?? s;
      // On a line of its own, so it doesn't run into the surrounding statement.
      const before = s > 0 && value[s - 1] !== "\n" ? "\n" : "";
      const after = e < value.length && value[e] !== "\n" ? "\n" : "";
      replaceRange(s, e, `${before}${text}${after}`);
    },
  }));

  /** Replace [from, to) with `text` through the textarea so ⌘Z undoes it. */
  const replaceRange = (from: number, to: number, text: string) => {
    const t = area.current;
    if (!t) return;
    t.focus();
    t.setSelectionRange(from, to);
    // execCommand keeps the browser's undo history; fall back to a plain change where it is missing.
    let done = false;
    try {
      done = document.execCommand?.("insertText", false, text) ?? false;
    } catch {
      done = false;
    }
    if (!done) onChange(value.slice(0, from) + text + value.slice(to));
  };

  const formatAtCursor = () => {
    const t = area.current;
    const s = t?.selectionStart ?? 0;
    const e = t?.selectionEnd ?? s;
    const range = e > s ? { start: s, end: e, text: value.slice(s, e) } : statementAt(value, s);
    if (!range) return false;
    const src = value.slice(range.start, range.end);
    const out = formatSql(src);
    if (out === src) return false;
    replaceRange(range.start, range.end, out);
    return true;
  };

  const tokens = useMemo(() => tokenize(value), [value]);

  const syncScroll = () => {
    if (pre.current && area.current) {
      pre.current.scrollTop = area.current.scrollTop;
      pre.current.scrollLeft = area.current.scrollLeft;
    }
  };

  // Highlighted copy of the text with a zero-width caret marker for positioning the menu.
  const rendered = useMemo(() => {
    const parts: React.ReactNode[] = [];
    let placed = false;
    tokens.forEach((t, i) => {
      const end = t.start + t.text.length;
      if (!placed && cursor >= t.start && cursor < end) {
        const cut = cursor - t.start;
        parts.push(
          <span key={`${i}a`} className={`tk-${t.kind}`}>
            {t.text.slice(0, cut)}
          </span>,
          <span key="caret" ref={caret} />,
          <span key={`${i}b`} className={`tk-${t.kind}`}>
            {t.text.slice(cut)}
          </span>,
        );
        placed = true;
      } else {
        parts.push(
          <span key={i} className={`tk-${t.kind}`}>
            {t.text}
          </span>,
        );
      }
    });
    if (!placed) parts.push(<span key="caret" ref={caret} />);
    parts.push("\n"); // keep the last empty line's height
    return parts;
  }, [tokens, cursor]);

  const suggest = (text: string, pos: number, force = false) => {
    const ctx = completionContext(text, pos);
    if (!force && ctx.prefix.length < 1 && !ctx.qualifier) return setMenu(null);
    const p = ctx.prefix.toLowerCase();
    const stmt = statementAt(text, pos)?.text ?? "";
    const alias = aliases(stmt);
    const byName = new Map(schema.map((t) => [t.name.toLowerCase(), t]));
    let items: Suggestion[] = [];
    if (ctx.qualifier) {
      const table = byName.get((alias[ctx.qualifier.toLowerCase()] ?? ctx.qualifier).toLowerCase());
      items = (table?.columns ?? []).map((c) => ({ label: c, kind: "column" as const, detail: table?.name }));
    } else {
      const wantTables = ctx.after && ["from", "join", "update", "into", "table"].includes(ctx.after);
      const tables = schema.map((t) => ({ label: t.name, kind: "table" as const, detail: t.schema }));
      const referenced = Object.values(alias)
        .map((n) => byName.get(n.toLowerCase()))
        .filter(Boolean) as SchemaTable[];
      const columns = [
        ...new Map([
          ...(fixedColumns ?? []).map((c) => [c.name, { label: c.name, kind: "column" as const, detail: c.type }] as const),
          ...referenced.flatMap((t) => t.columns.map((c) => [c, { label: c, kind: "column" as const, detail: t.name }] as const)),
        ]).values(),
      ];
      const keywords = [...KEYWORDS].map((k) => ({ label: k.toUpperCase(), kind: "keyword" as const }));
      items = wantTables ? tables : [...columns, ...tables, ...keywords];
    }
    const filtered = items
      .filter((s) => s.label.toLowerCase().startsWith(p) && s.label.toLowerCase() !== p)
      .slice(0, MAX_SUGGESTIONS);
    if (!filtered.length) return setMenu(null);
    requestAnimationFrame(() => {
      const c = caret.current;
      const box = area.current;
      if (!c || !box) return;
      setMenu({ items: filtered, index: 0, from: ctx.from, x: c.offsetLeft - box.scrollLeft, y: c.offsetTop - box.scrollTop + 20 });
    });
  };

  const accept = (s: Suggestion) => {
    const t = area.current!;
    const pos = t.selectionStart;
    const from = menu?.from ?? pos;
    const next = value.slice(0, from) + s.label + value.slice(pos);
    onChange(next);
    setMenu(null);
    const at = from + s.label.length;
    requestAnimationFrame(() => {
      t.setSelectionRange(at, at);
      setCursor(at);
    });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const mod = e.metaKey || e.ctrlKey;
    if (menu) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const d = e.key === "ArrowDown" ? 1 : -1;
        setMenu({ ...menu, index: (menu.index + d + menu.items.length) % menu.items.length });
        return;
      }
      if ((e.key === "Enter" && !mod) || e.key === "Tab") {
        e.preventDefault();
        accept(menu.items[menu.index]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setMenu(null);
        return;
      }
    }
    if (e.key === "Escape" && onEscape) {
      e.preventDefault();
      onEscape();
      return;
    }
    if (mod && e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey) onRunAll();
      else onRun();
    } else if (mod && e.shiftKey && (e.key === "f" || e.key === "F")) {
      e.preventDefault();
      formatAtCursor();
    } else if (mod && (e.key === "e" || e.key === "E")) {
      e.preventDefault();
      onExplain?.();
    } else if (mod && (e.key === "s" || e.key === "S")) {
      e.preventDefault();
      onSave?.();
    } else if (e.ctrlKey && e.key === " ") {
      e.preventDefault();
      suggest(value, e.currentTarget.selectionStart, true);
    } else if (e.key === "Tab" && !e.shiftKey) {
      e.preventDefault();
      const t = e.currentTarget;
      const s = t.selectionStart;
      onChange(value.slice(0, s) + "  " + value.slice(t.selectionEnd));
      requestAnimationFrame(() => t.setSelectionRange(s + 2, s + 2));
    }
  };

  useLayoutEffect(syncScroll);

  return (
    <div className={`sqled ${className ?? ""}`}>
      <pre ref={pre} className="sqled-hl" aria-hidden>
        {value ? rendered : <span className="sqled-ph">{placeholder}</span>}
      </pre>
      <textarea
        ref={area}
        className="sqled-input"
        value={value}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        aria-label={ariaLabel ?? "SQL editor"}
        onChange={(e) => {
          onChange(e.target.value);
          setCursor(e.target.selectionStart);
          suggest(e.target.value, e.target.selectionStart);
        }}
        onKeyDown={onKeyDown}
        onSelect={(e) => {
          setCursor(e.currentTarget.selectionStart);
          onSelectionChange?.(e.currentTarget.selectionEnd > e.currentTarget.selectionStart);
        }}
        onScroll={syncScroll}
        onBlur={() => setTimeout(() => setMenu(null), 120)}
      />
      {menu && (
        <ul className="sqled-menu" role="listbox" style={{ left: Math.max(8, menu.x), top: menu.y }}>
          {menu.items.map((s, i) => (
            <li
              key={`${s.kind}:${s.label}:${s.detail ?? ""}`}
              role="option"
              aria-selected={i === menu.index}
              className={i === menu.index ? "on" : ""}
              onMouseDown={(e) => {
                e.preventDefault();
                accept(s);
              }}
            >
              <span className={`sq-kind sq-${s.kind}`}>{s.kind === "keyword" ? "K" : s.kind === "table" ? "T" : "C"}</span>
              <span className="sq-label">{s.label}</span>
              {s.detail && <span className="sq-detail">{s.detail}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});

import { useEffect, useRef, useState } from "react";
import { FileJson } from "lucide-react";
import { Kbd } from "../ui";
import { same, type Doc } from "./edits";
import { parseQuery } from "./relaxed";
import { mod } from "../platform";

interface Props {
  title: string;
  /** Document to edit; empty for a new one. */
  doc?: Doc;
  /** For an existing document: its `_id`, which can't change. */
  lockedId?: unknown;
  onApply: (doc: Doc) => void;
  onClose: () => void;
}

/**
 * Edit one document as text (JSON or mongosh syntax). Applying stages the change;
 * nothing is written until Save.
 */
export function DocEditor({ title, doc, lockedId, onApply, onClose }: Props) {
  const [text, setText] = useState(() => JSON.stringify(doc ?? {}, null, 2));
  const ref = useRef<HTMLTextAreaElement>(null);
  const parsed = parseQuery(text);
  const idChanged = parsed.ok && lockedId !== undefined && "_id" in parsed.value && !same(parsed.value._id, lockedId);
  const error = !parsed.ok ? parsed.error : idChanged ? "_id can't be changed (duplicate the document instead)" : undefined;

  useEffect(() => {
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const apply = () => {
    if (!parsed.ok || error) return;
    const next = { ...parsed.value };
    if (lockedId !== undefined) next._id = lockedId;
    onApply(next);
    onClose();
  };

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="doc-editor" role="dialog" aria-label={title}>
        <header className="doc-editor-head">
          <FileJson size={14} />
          <h3>{title}</h3>
          <span className="spacer" />
          <span className="muted small">JSON or mongosh syntax</span>
        </header>
        <textarea
          ref={ref}
          className={`doc-editor-text${error ? " bad" : ""}`}
          value={text}
          spellCheck={false}
          aria-label="Document"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && mod(e)) (e.preventDefault(), apply());
          }}
        />
        <footer className="doc-editor-foot">
          {error ? <span className="doc-editor-err">{error}</span> : <span className="muted small">Changes are staged; press Save to write them.</span>}
          <span className="spacer" />
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={apply} disabled={!!error}>
            Apply <Kbd>⌘↵</Kbd>
          </button>
        </footer>
      </div>
    </div>
  );
}

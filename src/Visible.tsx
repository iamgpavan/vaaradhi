import { Fragment } from "react";

// C0 controls except tab and newline (which render fine), and DEL.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** `\x12`-style escape for one control character. */
export const escapeControl = (c: string) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`;

/**
 * Splits text into plain runs and control characters, so they can be drawn as visible
 * escapes instead of the font's "missing glyph" box. Display only: copy keeps the raw text.
 */
export function splitControls(text: string): { text: string; control?: true }[] {
  if (!CONTROL.test(text)) return [{ text }];
  const out: { text: string; control?: true }[] = [];
  let last = 0;
  for (const m of text.matchAll(CONTROLS)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push({ text: m[0], control: true });
    last = m.index + 1;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** Text with control characters shown as muted `\x12` chips. */
export function Visible({ text }: { text: string }) {
  const parts = splitControls(text);
  if (parts.length === 1 && !parts[0].control) return <>{text}</>;
  return (
    <>
      {parts.map((p, i) =>
        p.control ? (
          <span key={i} className="ctl-char" title={`Control character U+${p.text.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}`}>
            {escapeControl(p.text)}
          </span>
        ) : (
          <Fragment key={i}>{p.text}</Fragment>
        ),
      )}
    </>
  );
}

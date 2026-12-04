import { useMemo, useState } from "react";
import { X } from "lucide-react";
import { compare, defaultKey, type Diff, type Side } from "./compare";

/** Diff rows shown at once; the counts always cover everything. */
const SHOW = 500;

type Filter = "all" | "changed" | "added" | "removed";

interface Props {
  pinned: Side & { label: string };
  current: Side & { label: string };
  onUnpin: () => void;
}

/** Pinned result vs the latest one: matched on key columns, differences highlighted. */
export function ComparePanel({ pinned, current, onUnpin }: Props) {
  const shared = pinned.columns.filter((c) => current.columns.includes(c));
  const [key, setKey] = useState<string[]>(() => defaultKey(pinned.columns, current.columns));
  const [filter, setFilter] = useState<Filter>("all");
  const result = useMemo((): { diff?: Diff; error?: string } => {
    try {
      return { diff: compare(pinned, current, key) };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [pinned, current, key]);

  const toggleKey = (c: string) => setKey((k) => (k.includes(c) ? k.filter((x) => x !== c) : [...k, c]));
  const d = result.diff;
  const cols = [...current.columns, ...(d?.onlyLeft ?? [])];
  const cell = (side: Side, row: number, c: string) => {
    const i = side.columns.indexOf(c);
    return i < 0 ? undefined : side.rows[row][i];
  };

  type Line = { kind: "added" | "removed" | "changed"; side: Side; row: number; old?: number; cells?: string[] };
  const lines: Line[] = d
    ? [
        ...(filter === "all" || filter === "changed" ? d.changed.map((c): Line => ({ kind: "changed", side: current, row: c.right, old: c.left, cells: c.cells })) : []),
        ...(filter === "all" || filter === "added" ? d.added.map((r): Line => ({ kind: "added", side: current, row: r })) : []),
        ...(filter === "all" || filter === "removed" ? d.removed.map((r): Line => ({ kind: "removed", side: pinned, row: r })) : []),
      ]
    : [];

  return (
    <div className="compare">
      <div className="compare-head">
        <div className="compare-sides">
          <span>
            <b>Pinned</b> <code title={pinned.label}>{pinned.label}</code>
          </span>
          <span>
            <b>Latest</b> <code title={current.label}>{current.label}</code>
          </span>
        </div>
        <button className="btn ghost sm" onClick={onUnpin}>
          <X size={12} /> Unpin
        </button>
      </div>
      <div className="compare-keys" role="group" aria-label="Key columns">
        <span className="muted">Match rows on</span>
        {shared.map((c) => (
          <label key={c} className={`chip${key.includes(c) ? " on" : ""}`}>
            <input type="checkbox" checked={key.includes(c)} onChange={() => toggleKey(c)} /> {c}
          </label>
        ))}
      </div>
      {result.error ? (
        <div className="status error page-inset">{result.error}</div>
      ) : (
        d && (
          <>
            <div className="compare-summary" role="status">
              {(
                [
                  ["all", `${(d.changed.length + d.added.length + d.removed.length).toLocaleString()} differences`],
                  ["changed", `${d.changed.length.toLocaleString()} changed`],
                  ["added", `${d.added.length.toLocaleString()} added`],
                  ["removed", `${d.removed.length.toLocaleString()} removed`],
                ] as [Filter, string][]
              ).map(([f, text]) => (
                <button key={f} className={`chip${filter === f ? " on" : ""} ${f}`} onClick={() => setFilter(f)} aria-pressed={filter === f}>
                  {text}
                </button>
              ))}
              <span className="muted">{d.same.toLocaleString()} unchanged</span>
              {d.duplicates > 0 && <span className="muted">· {d.duplicates.toLocaleString()} rows skipped (key repeats)</span>}
              {(d.onlyLeft.length > 0 || d.onlyRight.length > 0) && (
                <span className="muted">
                  · columns {d.onlyRight.length > 0 && `added: ${d.onlyRight.join(", ")}`}
                  {d.onlyLeft.length > 0 && `${d.onlyRight.length ? "; " : ""}removed: ${d.onlyLeft.join(", ")}`}
                </span>
              )}
            </div>
            {lines.length === 0 ? (
              <div className="result-empty muted">{filter === "all" ? "No differences" : "None"}</div>
            ) : (
              <div className="compare-table">
                <table className="grid kv">
                  <thead>
                    <tr>
                      <th aria-label="Change" />
                      {cols.map((c) => (
                        <th key={c}>{c}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {lines.slice(0, SHOW).map((l) => (
                      <tr key={`${l.kind}:${l.row}`} className={`diff-${l.kind}`}>
                        <td className="diff-mark">{l.kind === "added" ? "+" : l.kind === "removed" ? "−" : "~"}</td>
                        {cols.map((c) => {
                          const v = cell(l.side, l.row, c);
                          const was = l.cells?.includes(c) && l.old !== undefined ? cell(pinned, l.old, c) : undefined;
                          return (
                            <td key={c} className={l.cells?.includes(c) ? "diff-cell" : v === null ? "null" : undefined} title={was !== undefined ? `was: ${was ?? "NULL"}` : undefined}>
                              {l.cells?.includes(c) && <s className="diff-old">{was ?? "NULL"}</s>}
                              {v === undefined ? "" : (v ?? "NULL")}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {lines.length > SHOW && <div className="muted small overview-note">Showing the first {SHOW} of {lines.length.toLocaleString()}.</div>}
              </div>
            )}
          </>
        )
      )}
    </div>
  );
}

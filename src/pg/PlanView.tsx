import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, TriangleAlert } from "lucide-react";
import { flatten, parsePlan, totalRows, type PlanNode } from "./plan";

const num = (n: number, digits = 0) => n.toLocaleString(undefined, { maximumFractionDigits: digits });
const ms = (n: number) => `${num(n, n < 10 ? 2 : n < 100 ? 1 : 0)} ms`;

/** An EXPLAIN result: a tree with each step's share of the work, or the server's own text. */
export function PlanView({ lines, truncated }: { lines: string[]; truncated?: boolean }) {
  const plan = useMemo(() => parsePlan(lines), [lines]);
  const [asText, setAsText] = useState(false);
  const heaviest = useMemo(() => (plan ? flatten(plan.root).reduce((a, b) => (b.self > a.self ? b : a)).id : -1), [plan]);
  // Rows whose details were toggled; the heaviest step starts open.
  const [toggled, setToggled] = useState<Set<number>>(new Set());
  const [toggledFor, setToggledFor] = useState(lines);
  if (toggledFor !== lines) {
    setToggledFor(lines);
    setToggled(new Set());
  }
  if (!plan) return <pre className="code-block plan">{lines.join("\n")}</pre>;

  const { timed, summary } = plan;
  const toggle = (id: number) => {
    const next = new Set(toggled);
    if (!next.delete(id)) next.add(id);
    setToggled(next);
  };
  const row = (n: PlanNode, depth: number): React.ReactNode[] => {
    const open = toggled.has(n.id) !== (n.id === heaviest) && n.details.length > 0;
    const pct = Math.round(n.share * 100);
    const Chevron = open ? ChevronDown : ChevronRight;
    return [
      <tr key={n.id} className={n.neverRun ? "never" : undefined}>
        <td style={{ paddingLeft: 10 + Math.min(depth, 24) * 18 }}>
          <button className="plan-step" onClick={() => toggle(n.id)} disabled={!n.details.length} aria-expanded={n.details.length ? open : undefined}>
            <Chevron size={12} aria-hidden style={{ visibility: n.details.length ? undefined : "hidden" }} />
            {n.role && <span className="muted">{n.role}:</span>} {n.title}
          </button>
          {n.notes.map((x) => (
            <span key={x.text} className={`plan-note${x.warn ? " warn" : ""}`}>
              {x.warn && <TriangleAlert size={10} aria-hidden />} {x.text}
            </span>
          ))}
          {open && <pre className="plan-details">{n.details.join("\n")}</pre>}
        </td>
        <td className="plan-share">
          <span className="plan-bar" aria-hidden>
            <span style={{ width: `${n.share * 100}%` }} />
          </span>
          <span className="plan-pct">{pct < 1 && n.self > 0 ? "<1" : pct}%</span>
        </td>
        <td className="n">{timed ? ms(n.self) : num(n.self)}</td>
        <td className="n" title={n.actual ? `The planner expected ${num(n.planRows)}${n.actual.loops > 1 ? " per loop" : ""}` : undefined}>
          {num(totalRows(n))}
        </td>
        {timed && <td className="n">{num(n.actual?.loops ?? 0)}</td>}
      </tr>,
      ...n.children.flatMap((c) => row(c, depth + 1)),
    ];
  };

  return (
    <div className="plan-view">
      <div className="plan-head">
        <div className="seg" role="group" aria-label="Plan view">
          <button className={asText ? "" : "on"} aria-pressed={!asText} onClick={() => setAsText(false)}>
            Tree
          </button>
          <button className={asText ? "on" : ""} aria-pressed={asText} onClick={() => setAsText(true)}>
            Text
          </button>
        </div>
        <span className="muted small">
          {timed
            ? summary.filter((l) => /^(Planning|Execution) Time/.test(l)).join(" · ")
            : "Not run: cost is the planner's estimate in its own units, not time."}
        </span>
        {truncated && <span className="plan-note warn">The plan is too long to show in full</span>}
      </div>
      {asText ? (
        <pre className="code-block plan">{lines.join("\n")}</pre>
      ) : (
        <div className="plan-scroll">
          <table className="plan-table">
            <thead>
              <tr>
                <th>Step</th>
                <th title={timed ? "This step's own part of the run time" : "This step's own part of the planner's cost"}>Share</th>
                <th className="n" title="Without the steps below it">
                  {timed ? "Own time" : "Own cost"}
                </th>
                <th className="n">{timed ? "Rows" : "Rows (est.)"}</th>
                {timed && <th className="n">Loops</th>}
              </tr>
            </thead>
            <tbody>{row(plan.root, 0)}</tbody>
          </table>
        </div>
      )}
    </div>
  );
}

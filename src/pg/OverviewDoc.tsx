import { ErrorState, Loading } from "../ui";
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { asApiError } from "../api";
import type { SessionClient } from "../session";
import { useConfirm, type ConfirmRequest } from "../useConfirm";
import { fmtBytes } from "../format";

type Level = "ok" | "warn" | "danger";
interface Meter {
  fraction: number;
  level: Level;
}

/** One display-ready block from the `overview` op; the backend decides the content. */
export interface Section {
  title: string;
  /** Label, value, and an optional meter for ratios against a limit. */
  facts?: [string, string, Meter?][];
  columns?: string[];
  rows?: (string | null)[][];
  /** Horizontal stacked bars, one per row, drawn above the table. */
  chart?: { label: number[]; total: number; series: string[]; unit?: "bytes"; values: number[][] };
  /** A size bar inside one column, one value per row. */
  inlineBar?: { column: number; values: number[] };
  /** Column whose non-empty values are warnings (shown with an icon). */
  statusColumn?: number;
  /** Rows are running operations that `killOperation` can stop, by the id in `idColumn`. */
  kill?: { idColumn: number; terminate: boolean };
  note?: string | null;
  error?: string;
}

/** Server and database snapshot. Loads once; refreshes only on request. */
export function OverviewDoc({ client }: { client: SessionClient }) {
  const [sections, setSections] = useState<Section[]>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [at, setAt] = useState<Date>();
  const { confirm, dialog } = useConfirm();
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();

  /** Stop one listed operation after confirming, then reload the snapshot. */
  const kill = async (s: Section, row: (string | null)[], terminate: boolean) => {
    const id = row[s.kill!.idColumn];
    if (!id) return;
    const query = row[row.length - 1] ?? "";
    const req: ConfirmRequest = terminate
      ? { title: "Terminate connection", message: `Close connection ${id}? Its running query is cancelled and any open transaction rolls back.`, detail: query, action: "Terminate" }
      : { title: "Cancel query", message: `Cancel the query running on ${id}?`, detail: query, action: "Cancel query" };
    if (!(await confirm(req))) return;
    try {
      const r = await client.call<{ killed: boolean }>({ op: "killOperation", id, terminate });
      setNotice(r.killed ? { text: terminate ? `Terminated ${id}` : `Cancelled the query on ${id}` } : { text: `${id} had already finished, or isn't yours to stop`, error: true });
    } catch (e) {
      setNotice({ text: asApiError(e).message, error: true });
    }
    load();
  };

  const load = useCallback(() => {
    setLoading(true);
    setError(undefined);
    client
      .call<{ sections: Section[] }>({ op: "overview" })
      .then((r) => {
        setSections(r.sections);
        setAt(new Date());
      })
      .catch((e) => setError(asApiError(e).message))
      .finally(() => setLoading(false));
  }, [client]);
  useEffect(load, [load]);

  // A failed first load offers Retry; a failed refresh keeps the last snapshot.
  if (error && !sections) return <ErrorState message={error} onRetry={load} />;
  if (!sections)
    return (
      <Loading label="Loading overview…" />
    );

  return (
    <div className="structure">
      {dialog}
      <div className="structure-meta muted">
        {at && <span>Updated {at.toLocaleTimeString()}</span>}
        <button className="btn sm" onClick={load} disabled={loading}>
          <RefreshCw size={12} className={loading ? "spin" : undefined} /> Refresh
        </button>
      </div>
      {error && <ErrorState message={`Refresh failed: ${error}`} inline />}
      {notice && (
        <div className={`status ${notice.error ? "error" : "muted"} small`} role="status">
          {notice.text}
        </div>
      )}
      {sections.map((s) => (
        <SectionView key={s.title} s={s} onKill={s.kill && !client.readOnly ? (row, terminate) => kill(s, row, terminate) : undefined} />
      ))}
    </div>
  );
}

function SectionView({ s, onKill }: { s: Section; onKill?: (row: (string | null)[], terminate: boolean) => void }) {
  if (s.facts)
    return (
      <div className="stat-cards">
        {s.facts.map(([label, value, meter]) => (
          <div key={label} className="stat-card">
            <span className="stat-label">
              {label}
              {meter && meter.level !== "ok" && (
                <span className={`stat-flag ${meter.level}`}>
                  <AlertTriangle size={10} /> Check
                </span>
              )}
            </span>
            <span className="stat-value">{value}</span>
            {meter && (
              <span className={`meter ${meter.level}`} role="meter" aria-label={label} aria-valuenow={Math.round(meter.fraction * 100)} aria-valuemin={0} aria-valuemax={100}>
                <span style={{ width: `${meter.fraction * 100}%` }} />
              </span>
            )}
          </div>
        ))}
      </div>
    );
  return (
    <>
      <h4>{s.title}</h4>
      {s.error ? (
        <div className="status error">{s.error}</div>
      ) : !s.rows?.length ? (
        <div className="muted small">None</div>
      ) : (
        <>
          {s.chart && <StackedBars rows={s.rows} chart={s.chart} />}
          <table className="grid kv structure-table">
            <thead>
              <tr>
                {s.columns?.map((c) => (
                  <th key={c}>{c}</th>
                ))}
                {onKill && <th aria-label="Actions" />}
              </tr>
            </thead>
            <tbody>
              {s.rows.map((r, i) => (
                <tr key={i}>
                  {r.map((v, j) => (
                    <td key={j} className={v === null ? "null" : undefined}>
                      <Cell s={s} row={i} col={j} value={v} />
                    </td>
                  ))}
                  {onKill && (
                    <td className="row-actions">
                      <button className="btn ghost sm" onClick={() => onKill(r, false)}>
                        Cancel
                      </button>
                      {s.kill?.terminate && (
                        <button className="btn ghost sm danger" onClick={() => onKill(r, true)}>
                          Terminate
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {s.note && !s.error && <div className="muted small overview-note">{s.note}</div>}
    </>
  );
}

function Cell({ s, row, col, value }: { s: Section; row: number; col: number; value: string | null }) {
  if (col === s.statusColumn && value)
    return (
      <span className="status-tag">
        <AlertTriangle size={10} /> {value}
      </span>
    );
  const bar = s.inlineBar?.column === col ? s.inlineBar : undefined;
  if (bar) {
    const max = Math.max(...bar.values, 1);
    return (
      <span className="inline-bar">
        <span className="inline-bar-track">
          <span style={{ width: `${(bar.values[row] / max) * 100}%` }} />
        </span>
        {value}
      </span>
    );
  }
  return <>{value ?? ""}</>;
}

/** One bar per row, segments per series; scaled to the largest total. */
function StackedBars({ rows, chart }: { rows: (string | null)[][]; chart: NonNullable<Section["chart"]> }) {
  const fmt = (n: number) => (chart.unit === "bytes" ? fmtBytes(n) : n.toLocaleString());
  const totals = chart.values.map((v) => v.reduce((a, b) => a + b, 0));
  const max = Math.max(...totals, 1);
  return (
    <div className="hbars">
      {chart.series.length > 1 && (
        <div className="hbars-legend">
          {chart.series.map((name, k) => (
            <span key={name}>
              <i className={`hbars-swatch s${k}`} /> {name}
            </span>
          ))}
        </div>
      )}
      {rows.map((r, i) => {
        const label = chart.label.map((c) => r[c]).join(".");
        return (
          <div key={i} className="hbars-row">
            <span className="hbars-label" title={label}>
              {label}
            </span>
            <span className="hbars-track">
              <span className="hbars-bar" style={{ width: `${(totals[i] / max) * 100}%` }}>
                {chart.values[i].map((v, k) =>
                  v > 0 ? (
                    <span key={k} className={`hbars-seg s${k}`} style={{ flexGrow: v }} title={`${label} · ${chart.series[k]}: ${fmt(v)}`} />
                  ) : null,
                )}
              </span>
              <span className="hbars-value">{r[chart.total]}</span>
            </span>
          </div>
        );
      })}
    </div>
  );
}

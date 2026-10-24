import { useCallback, useEffect, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { asApiError } from "../api";
import type { SessionClient } from "../session";

/** One display-ready block from the `overview` op; the backend decides the content. */
export interface Section {
  title: string;
  facts?: [string, string][];
  columns?: string[];
  rows?: (string | null)[][];
  note?: string | null;
  error?: string;
}

/** Server and database snapshot. Loads once; refreshes only on request. */
export function OverviewDoc({ client }: { client: SessionClient }) {
  const [sections, setSections] = useState<Section[]>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [at, setAt] = useState<Date>();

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

  if (error) return <div className="status error page-inset">{error}</div>;
  if (!sections)
    return (
      <div className="result-empty">
        <Loader2 size={14} className="spin" />
      </div>
    );

  return (
    <div className="structure">
      <div className="structure-meta muted">
        {at && <span>Updated {at.toLocaleTimeString()}</span>}
        <button className="btn sm" onClick={load} disabled={loading}>
          <RefreshCw size={12} className={loading ? "spin" : undefined} /> Refresh
        </button>
      </div>
      {sections.map((s) => (
        <SectionView key={s.title} s={s} />
      ))}
    </div>
  );
}

function SectionView({ s }: { s: Section }) {
  if (s.facts)
    return (
      <div className="stat-cards">
        {s.facts.map(([label, value]) => (
          <div key={label} className="stat-card">
            <span className="stat-label">{label}</span>
            <span className="stat-value">{value}</span>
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
        <table className="grid kv structure-table">
          <thead>
            <tr>
              {s.columns?.map((c) => (
                <th key={c}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {s.rows.map((r, i) => (
              <tr key={i}>
                {r.map((v, j) => (
                  <td key={j} className={v === null ? "null" : undefined}>
                    {v ?? ""}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {s.note && !s.error && <div className="muted small overview-note">{s.note}</div>}
    </>
  );
}

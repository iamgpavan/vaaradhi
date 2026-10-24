import type { ResultSet } from "./api";

export function ResultGrid({ result }: { result: ResultSet }) {
  if (!result.columns.length) {
    return (
      <div className="result-empty">
        {result.affected != null ? `${result.affected} row${result.affected === 1 ? "" : "s"} affected` : "Done"}
      </div>
    );
  }
  return (
    <div className="grid-wrap">
      <table className="grid">
        <thead>
          <tr>
            <th className="rownum">#</th>
            {result.columns.map((c, i) => (
              <th key={i}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {result.rows.map((row, r) => (
            <tr key={r}>
              <td className="rownum">{r + 1}</td>
              {row.map((v, c) => (
                <td key={c} className={v == null ? "null" : ""} title={v ?? "NULL"}>
                  {v ?? "NULL"}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {result.rows.length === 0 && <div className="result-empty">No rows</div>}
    </div>
  );
}

export function ResultMeta({ result }: { result: ResultSet }) {
  return (
    <span className="result-meta">
      {result.columns.length > 0 && (
        <>
          {result.rowCount.toLocaleString()} row{result.rowCount === 1 ? "" : "s"}
          {result.truncated && ` · showing first ${result.rows.length.toLocaleString()}`}
          {" · "}
        </>
      )}
      {result.elapsedMs} ms
    </span>
  );
}

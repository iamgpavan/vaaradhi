import { useEffect, useState } from "react";
import { KeyRound, Loader2 } from "lucide-react";
import { asApiError } from "../api";
import type { SessionClient } from "../session";

interface Structure {
  columns: { name: string; type: string; nullable: boolean; default: string | null; primaryKey: boolean; comment: string | null }[];
  indexes: { name: string; definition: string; unique: boolean; primary: boolean }[];
  constraints: { name: string; kind: string; definition: string }[];
  referencedBy: { table: string; name: string; definition: string }[];
  kind: string;
  estimatedRows: number;
  sizeBytes: number;
  comment: string | null;
  viewDefinition: string | null;
  ddl?: string | null;
}

export const fmtBytes = (n: number) => {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
};

export function StructureView({ client, schema, table }: { client: SessionClient; schema: string; table: string }) {
  const [s, setS] = useState<Structure>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    client
      .call<Structure>({ op: "tableStructure", schema, table })
      .then(setS)
      .catch((e) => setError(asApiError(e).message));
  }, [client, schema, table]);

  if (error) return <div className="status error page-inset">{error}</div>;
  if (!s)
    return (
      <div className="result-empty">
        <Loader2 size={14} className="spin" />
      </div>
    );

  return (
    <div className="structure">
      <div className="structure-meta muted">
        {s.estimatedRows >= 0 && <span>~{s.estimatedRows.toLocaleString()} rows</span>}
        {s.sizeBytes > 0 && <span>{fmtBytes(s.sizeBytes)}</span>}
        {s.comment && <span>“{s.comment}”</span>}
      </div>

      <h4>Columns</h4>
      <table className="grid kv structure-table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Type</th>
            <th>Nullable</th>
            <th>Default</th>
            <th>Comment</th>
          </tr>
        </thead>
        <tbody>
          {s.columns.map((c) => (
            <tr key={c.name}>
              <td>
                {c.primaryKey && <KeyRound size={11} className="pk" />} {c.name}
              </td>
              <td className="mono">{c.type}</td>
              <td>{c.nullable ? "yes" : "no"}</td>
              <td className="mono">{c.default ?? ""}</td>
              <td>{c.comment ?? ""}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {s.indexes.length > 0 && (
        <>
          <h4>Indexes</h4>
          <ul className="def-list">
            {s.indexes.map((i) => (
              <li key={i.name}>
                <b>{i.name}</b>
                {i.primary ? <span className="tag">primary</span> : i.unique ? <span className="tag">unique</span> : null}
                <code>{i.definition}</code>
              </li>
            ))}
          </ul>
        </>
      )}

      {s.constraints.length > 0 && (
        <>
          <h4>Constraints</h4>
          <ul className="def-list">
            {s.constraints.map((c) => (
              <li key={c.name}>
                <b>{c.name}</b>
                <span className="tag">{c.kind}</span>
                <code>{c.definition}</code>
              </li>
            ))}
          </ul>
        </>
      )}

      {s.referencedBy.length > 0 && (
        <>
          <h4>Referenced by</h4>
          <ul className="def-list">
            {s.referencedBy.map((r) => (
              <li key={r.table + r.name}>
                <b>{r.table}</b>
                <span className="muted">{r.name}</span>
                <code>{r.definition}</code>
              </li>
            ))}
          </ul>
        </>
      )}

      {s.ddl && (
        <>
          <h4>Definition</h4>
          <pre className="code-block bordered">{s.ddl}</pre>
        </>
      )}

      {s.viewDefinition && (
        <>
          <h4>Definition</h4>
          <pre className="code-block bordered">{s.viewDefinition}</pre>
        </>
      )}
    </div>
  );
}

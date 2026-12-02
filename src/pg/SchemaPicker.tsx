import { useEffect, useState } from "react";
import { FolderTree } from "lucide-react";
import type { TreeNode } from "../api";
import type { SessionClient } from "../session";

/**
 * Default schema for unqualified names (Postgres search_path). It is a session
 * setting, so it applies to every tab on the same database; the tooltip says so.
 */
export function SchemaPicker({ client, database }: { client: SessionClient; database?: string }) {
  const [schemas, setSchemas] = useState<string[]>([]);
  const [current, setCurrent] = useState<string>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let live = true;
    client.call<TreeNode[]>({ op: "browse", path: [] }).then((n) => live && Array.isArray(n) && setSchemas(n.map((x) => x.name)), () => {});
    client.call<{ schemas: string[] }>({ op: "searchPath" }).then((r) => live && setCurrent(r?.schemas?.[0]), () => {});
    return () => {
      live = false;
    };
  }, [client]);

  // Another tab on the same session may have changed it.
  const shown = client.searchPath?.[0] ?? current;

  const pick = async (schema: string) => {
    setError(undefined);
    // Keep public after the chosen schema so extension functions installed there still resolve.
    const path = schema !== "public" && schemas.includes("public") ? [schema, "public"] : [schema];
    try {
      const eff = await client.setSearchPath(path);
      setCurrent(eff[0] ?? schema);
    } catch (e) {
      setError((e as { message?: string }).message ?? "Could not set schema");
    }
  };

  if (!schemas.length) return null;
  return (
    <label
      className={`schema-pick${error ? " error" : ""}`}
      title={error ?? `Unqualified table names resolve in this schema. Applies to every tab on ${database ?? "this database"}.`}
    >
      <FolderTree size={12} />
      <select value={shown ?? ""} onChange={(e) => pick(e.target.value)} aria-label="Default schema">
        {shown == null && <option value="">(none)</option>}
        {schemas.map((s) => (
          <option key={s} value={s}>
            {s}
          </option>
        ))}
      </select>
    </label>
  );
}

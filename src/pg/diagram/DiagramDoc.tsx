import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Download, Eye, KeyRound, Link2, Loader2, RefreshCw, Table2, X } from "lucide-react";
import { asApiError, type TreeNode } from "../../api";
import type { SessionClient } from "../../session";
import { Canvas } from "./Canvas";
import { diagramSvg, saveExport, svgToPng } from "./export";
import { LARGE, MAX_COLUMNS, buildGraph, layout, tableId, type Box, type Layout, type Link, type SchemaGraph } from "./graph";

/** One table. Columns only when zoomed in enough to read them. */
function renderBox(box: Box, detail: boolean) {
  const t = box.table;
  const more = t.columns.length - MAX_COLUMNS;
  return (
    <div className={`erd-node ${box.external ? "external" : ""} ${detail ? "" : "far"}`} style={{ width: box.width, height: box.height }}>
      <div className="erd-head" title={`${t.schema}.${t.name}`}>
        {t.kind === "view" ? <Eye size={12} /> : <Table2 size={12} />}
        <span className="erd-name">{t.name}</span>
        {box.external && <span className="erd-schema">{t.schema}</span>}
      </div>
      {detail && (
        <ul className="erd-cols">
          {t.columns.slice(0, MAX_COLUMNS).map((c) => (
            <li key={c.name}>
              <span className="erd-key">{c.pk ? <KeyRound size={10} className="pk" /> : box.fk.has(c.name) ? <Link2 size={10} /> : null}</span>
              <span className="erd-col">{c.name}</span>
              <span className="erd-type">
                {c.type}
                {c.nullable ? "?" : ""}
              </span>
            </li>
          ))}
          {more > 0 && <li className="muted">+{more} more</li>}
        </ul>
      )}
    </div>
  );
}

const describe = (l: Link) => `${l.edge.fromTable}(${l.edge.fromColumns.join(", ")}) → ${l.edge.toTable}(${l.edge.toColumns.join(", ")})`;

interface Props {
  client: SessionClient;
  /** Open a table tab (double-click on a box). */
  onOpenTable: (schema: string, table: string) => void;
}

/** ER diagram of one schema: tables, columns and foreign keys. */
export default function DiagramDoc({ client, onOpenTable }: Props) {
  const [schemas, setSchemas] = useState<string[]>([]);
  const [schema, setSchema] = useState<string>();
  const [graph, setGraph] = useState<SchemaGraph>();
  const [error, setError] = useState<string>();
  const [focus, setFocus] = useState<string>();
  const [focusText, setFocusText] = useState("");
  const [hops, setHops] = useState(1);
  const [showAll, setShowAll] = useState(false);
  const [laid, setLaid] = useState<Layout>();
  const [selected, setSelected] = useState<string>();
  const [reload, setReload] = useState(0);
  const listId = useId();
  const [exported, setExported] = useState<{ ok: boolean; text: string }>();
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    client
      .call<TreeNode[]>({ op: "browse", path: [] })
      .then((nodes) => {
        const names = nodes.filter((n) => n.kind === "schema").map((n) => n.name);
        setSchemas(names);
        // MySQL schemas are databases: start on the connection's own one.
        setSchema((cur) => cur ?? (client.database && names.includes(client.database) ? client.database : names[0]));
      })
      .catch((e) => setError(asApiError(e).message));
  }, [client]);

  useEffect(() => {
    if (!schema) return;
    let live = true;
    setGraph(undefined);
    setError(undefined);
    client
      .call<SchemaGraph>({ op: "schemaGraph", schema })
      .then((g) => live && setGraph(g))
      .catch((e) => live && setError(asApiError(e).message));
    return () => {
      live = false;
    };
  }, [client, schema, reload]);

  const large = !!graph && graph.tables.length > LARGE;
  const built = useMemo(() => (graph && (!large || focus || showAll) ? buildGraph(graph, focus, hops) : undefined), [graph, large, focus, showAll, hops]);

  useEffect(() => {
    if (!built) return;
    let live = true;
    setLaid(undefined);
    setSelected(focus);
    layout(built.boxes, built.links)
      .then((l) => live && setLaid(l))
      .catch((e) => live && setError(`Layout failed: ${e instanceof Error ? e.message : e}`));
    return () => {
      live = false;
    };
  }, [built, focus]);

  const tableNames = useMemo(() => graph?.tables.map((t) => tableId(t.schema, t.name)) ?? [], [graph]);
  const applyFocus = useCallback(
    (text: string) => {
      setFocusText(text);
      const id = tableNames.find((n) => n === text || n.endsWith(`.${text}`));
      if (id) setFocus(id);
    },
    [tableNames],
  );
  const clearFocus = () => {
    setFocus(undefined);
    setFocusText("");
  };
  const open = useCallback((b: Box) => onOpenTable(b.table.schema, b.table.name), [onOpenTable]);

  const exportAs = async (format: "svg" | "png") => {
    if (!laid || !built) return;
    setExporting(true);
    setExported(undefined);
    try {
      const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
      const svg = diagramSvg(laid, built.boxes, built.links, dark);
      const bytes = format === "svg" ? new TextEncoder().encode(svg) : await svgToPng(svg, laid.width, laid.height);
      const name = `${schema ?? "schema"}${focus ? `-${focus.split(".").pop()}` : ""}-diagram.${format}`;
      const path = await saveExport(name, bytes);
      setExported({ ok: true, text: `Saved to ${path.replace(/^.*\/(Downloads\/)/, "$1")}` });
    } catch (e) {
      setExported({ ok: false, text: `Export failed: ${asApiError(e).message}` });
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="diagram">
      <div className="diagram-bar">
        {schemas.length > 1 && (
          <select
            value={schema}
            onChange={(e) => {
              setSchema(e.target.value);
              clearFocus();
              setShowAll(false);
            }}
            aria-label="Schema"
          >
            {schemas.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        )}
        <div className="diagram-focus">
          <input list={listId} value={focusText} onChange={(e) => applyFocus(e.target.value)} placeholder="Focus on a table…" spellCheck={false} />
          <datalist id={listId}>
            {tableNames.map((n) => (
              <option key={n} value={n} />
            ))}
          </datalist>
          {focus && (
            <button className="icon-btn sm" onClick={clearFocus} aria-label="Clear focus" title="Clear focus">
              <X size={12} />
            </button>
          )}
        </div>
        {focus && (
          <div className="seg small" role="group" aria-label="Neighbour depth">
            {[1, 2].map((h) => (
              <button key={h} className={hops === h ? "on" : ""} onClick={() => setHops(h)}>
                {h} hop{h > 1 ? "s" : ""}
              </button>
            ))}
          </div>
        )}
        <span className="muted small diagram-count">
          {built && `${built.boxes.length} tables · ${built.links.length} relationships`}
          {graph?.truncated && " · first 1000 tables only"}
        </span>
        {exported && <span className={`small ${exported.ok ? "muted" : "error-text"}`}>{exported.text}</span>}
        {(["svg", "png"] as const).map((f) => (
          <button key={f} className="btn sm" onClick={() => exportAs(f)} disabled={!laid || exporting} title={`Export the diagram as ${f.toUpperCase()} to Downloads`}>
            <Download size={12} /> {f.toUpperCase()}
          </button>
        ))}
        <button className="btn sm" onClick={() => setReload((n) => n + 1)} title="Reload schema">
          <RefreshCw size={12} /> Refresh
        </button>
      </div>

      {error ? (
        <div className="status error page-inset">{error}</div>
      ) : !graph ? (
        <div className="result-empty">
          <Loader2 size={14} className="spin" />
        </div>
      ) : graph.tables.length === 0 ? (
        <div className="result-empty muted">No tables in this schema.</div>
      ) : !built ? (
        <div className="result-empty muted diagram-large">
          <p>This schema has {graph.tables.length.toLocaleString()} tables. Pick a table above to see it with its neighbours.</p>
          <button className="btn sm" onClick={() => setShowAll(true)}>
            Show all anyway
          </button>
        </div>
      ) : !laid ? (
        <div className="result-empty muted">
          <Loader2 size={14} className="spin" /> Laying out {built.boxes.length} tables…
        </div>
      ) : (
        <Canvas layout={laid} boxes={built.boxes} links={built.links} selected={selected} onSelect={setSelected} onOpen={open} renderBox={renderBox} describe={describe} />
      )}
      {laid && <div className="diagram-hint muted small">Click a table to highlight its links · double-click to open · ⌘ + scroll or pinch to zoom</div>}
    </div>
  );
}

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Background, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, useStore, type Edge, type Node, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Eye, KeyRound, Link2, Loader2, RefreshCw, Table2, X } from "lucide-react";
import { asApiError, type TreeNode } from "../../api";
import type { SessionClient } from "../../session";
import { LARGE, MAX_COLUMNS, buildGraph, layout, tableId, type Box, type SchemaGraph } from "./graph";

type TableData = { box: Box };
type TableFlowNode = Node<TableData, "table">;

/** Columns are drawn only when zoomed in enough to read them. */
function TableNode({ data: { box } }: NodeProps<TableFlowNode>) {
  const detail = useStore((s) => s.transform[2] >= 0.45);
  const t = box.table;
  const more = t.columns.length - MAX_COLUMNS;
  return (
    <div className={`erd-node ${box.external ? "external" : ""} ${detail ? "" : "far"}`} style={{ width: box.width, height: box.height }}>
      <Handle type="target" position={Position.Left} />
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
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

const nodeTypes = { table: TableNode };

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
  const [positions, setPositions] = useState<Map<string, { x: number; y: number }>>();
  const [selected, setSelected] = useState<string>();
  const [reload, setReload] = useState(0);
  const listId = useId();

  useEffect(() => {
    client
      .call<TreeNode[]>({ op: "browse", path: [] })
      .then((nodes) => {
        const names = nodes.filter((n) => n.kind === "schema").map((n) => n.name);
        setSchemas(names);
        setSchema((cur) => cur ?? names[0]);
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
    setPositions(undefined);
    layout(built.boxes, built.links)
      .then((p) => live && setPositions(p))
      .catch((e) => live && setError(`Layout failed: ${e instanceof Error ? e.message : e}`));
    return () => {
      live = false;
    };
  }, [built]);

  const nodes: TableFlowNode[] = useMemo(
    () => (built && positions ? built.boxes.map((box) => ({ id: box.id, type: "table", position: positions.get(box.id) ?? { x: 0, y: 0 }, data: { box }, width: box.width, height: box.height })) : []),
    [built, positions],
  );
  const edges: Edge[] = useMemo(
    () =>
      (built?.links ?? []).map((l) => {
        const hot = selected !== undefined && (l.source === selected || l.target === selected);
        return {
          id: l.id,
          source: l.source,
          target: l.target,
          type: "smoothstep",
          className: hot ? "erd-edge hot" : "erd-edge",
          zIndex: hot ? 1 : 0,
          markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
          ariaLabel: `${l.edge.fromTable}(${l.edge.fromColumns.join(", ")}) references ${l.edge.toTable}(${l.edge.toColumns.join(", ")})`,
        };
      }),
    [built, selected],
  );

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

  return (
    <div className="diagram">
      <div className="diagram-bar">
        {schemas.length > 1 && (
          <select
            className="diagram-schema"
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
          <p>
            This schema has {graph.tables.length.toLocaleString()} tables. Pick a table above to see it with its neighbours.
          </p>
          <button className="btn sm" onClick={() => setShowAll(true)}>
            Show all anyway
          </button>
        </div>
      ) : !positions ? (
        <div className="result-empty muted">
          <Loader2 size={14} className="spin" /> Laying out {built.boxes.length} tables…
        </div>
      ) : (
        <ReactFlow
          key={`${schema}|${focus}|${hops}|${showAll}`}
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          fitView
          fitViewOptions={{ padding: 0.1, maxZoom: 1 }}
          minZoom={0.05}
          maxZoom={2}
          onlyRenderVisibleElements
          nodesConnectable={false}
          edgesFocusable={false}
          deleteKeyCode={null}
          onNodeClick={(_, n) => setSelected(n.id)}
          onNodeDoubleClick={(_, n) => {
            const t = (n.data as TableData).box.table;
            onOpenTable(t.schema, t.name);
          }}
          onPaneClick={() => setSelected(undefined)}
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={24} size={1} />
          <Controls showInteractive={false} />
          <MiniMap pannable zoomable nodeStrokeWidth={2} />
        </ReactFlow>
      )}
      <div className="diagram-hint muted small">Click a table to highlight its relationships · double-click to open it</div>
    </div>
  );
}

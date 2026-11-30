import ELK, { type ElkNode } from "elkjs/lib/elk-api";
import elkWorkerUrl from "elkjs/lib/elk-worker.min.js?url";

/** What the `schemaGraph` op returns. */
export interface SchemaGraph {
  tables: GraphTable[];
  edges: GraphEdge[];
  truncated: boolean;
}
export interface GraphTable {
  schema: string;
  name: string;
  kind: "table" | "view";
  columns: { name: string; type: string; pk: boolean; nullable: boolean }[];
}
export interface GraphEdge {
  name: string;
  fromSchema: string;
  fromTable: string;
  fromColumns: string[];
  toSchema: string;
  toTable: string;
  toColumns: string[];
  /** Guessed from field names and sampled values (MongoDB), not declared. */
  inferred?: boolean;
}

/** Above this many tables the diagram opens in focus mode. */
export const LARGE = 150;
/** Columns drawn per table; the rest are summarised. */
export const MAX_COLUMNS = 30;
export const NODE_WIDTH = 240;
const HEADER = 34;
const ROW = 22;

export const tableId = (schema: string, name: string) => `${schema}.${name}`;

export interface Box {
  id: string;
  table: GraphTable;
  /** Referenced from this schema but defined in another one. */
  external: boolean;
  /** Columns that are part of a foreign key. */
  fk: Set<string>;
  width: number;
  height: number;
}
export interface Link {
  id: string;
  source: string;
  target: string;
  edge: GraphEdge;
}

export function boxHeight(columns: number) {
  const shown = Math.min(columns, MAX_COLUMNS);
  return HEADER + shown * ROW + (columns > MAX_COLUMNS ? ROW : 0) + 6;
}

/**
 * Tables and links to draw. With `focus`, only that table and those within
 * `hops` foreign keys of it (in either direction).
 */
export function buildGraph(g: SchemaGraph, focus?: string, hops = 1): { boxes: Box[]; links: Link[] } {
  const tables = new Map(g.tables.map((t) => [tableId(t.schema, t.name), t]));
  const fk = new Map<string, Set<string>>();
  const links: Link[] = g.edges.map((e) => {
    const source = tableId(e.fromSchema, e.fromTable);
    const target = tableId(e.toSchema, e.toTable);
    if (!fk.has(source)) fk.set(source, new Set());
    e.fromColumns.forEach((c) => fk.get(source)!.add(c));
    // Tables in other schemas appear as header-only boxes.
    for (const [id, schema, name] of [[source, e.fromSchema, e.fromTable], [target, e.toSchema, e.toTable]] as const)
      if (!tables.has(id)) tables.set(id, { schema, name, kind: "table", columns: [] });
    return { id: `${source}:${e.name}`, source, target, edge: e };
  });
  const inSchema = new Set(g.tables.map((t) => tableId(t.schema, t.name)));

  let keep: Set<string> | undefined;
  if (focus && tables.has(focus)) {
    keep = new Set([focus]);
    let frontier = [focus];
    for (let h = 0; h < hops; h++) {
      const next: string[] = [];
      for (const l of links)
        for (const [a, b] of [[l.source, l.target], [l.target, l.source]])
          if (frontier.includes(a) && !keep.has(b)) {
            keep.add(b);
            next.push(b);
          }
      frontier = next;
    }
  }

  const boxes: Box[] = [];
  for (const [id, table] of tables) {
    if (keep && !keep.has(id)) continue;
    boxes.push({ id, table, external: !inSchema.has(id), fk: fk.get(id) ?? new Set(), width: NODE_WIDTH, height: boxHeight(table.columns.length) });
  }
  return { boxes, links: keep ? links.filter((l) => keep.has(l.source) && keep.has(l.target)) : links };
}

export interface Point {
  x: number;
  y: number;
}
export interface Layout {
  pos: Map<string, Point>;
  /** Orthogonal route per link id, from the source box to the target box. */
  routes: Map<string, Point[]>;
  width: number;
  height: number;
}

let elk: InstanceType<typeof ELK> | undefined;
// The worker holds ELK's whole runtime in memory; let it go when diagrams sit idle.
const WORKER_IDLE_MS = 60_000;
let running = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
function releaseWorkerLater() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (running > 0 || !elk) return;
    elk.terminateWorker();
    elk = undefined;
  }, WORKER_IDLE_MS);
}

// Layouts are cached by graph shape; keep only the most recent few.
const CACHE_MAX = 16;
const cache = new Map<string, Layout>();
function remember(key: string, l: Layout) {
  cache.delete(key);
  cache.set(key, l);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
}

/**
 * Positions and edge routes, computed off the main thread and cached by the
 * graph's shape, so reopening an unchanged diagram is instant.
 *
 * ELK must stay in its worker: its compiled code assigns methods onto plain
 * objects, which throws under Tauri's frozen prototypes (applied to the page,
 * not to workers). Never import `elk.bundled` on the main thread.
 */
export async function layout(boxes: Box[], links: Link[]): Promise<Layout> {
  const key = boxes.map((b) => `${b.id}:${b.height}`).join("|") + "#" + links.map((l) => l.id).join("|");
  const hit = cache.get(key);
  if (hit) {
    remember(key, hit); // refresh its place in the LRU order
    return hit;
  }
  clearTimeout(idleTimer);
  elk ??= new ELK({ workerUrl: elkWorkerUrl });
  const ids = new Set(boxes.map((b) => b.id));
  const input: ElkNode = {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.layered.spacing.nodeNodeBetweenLayers": "90",
      "elk.layered.spacing.edgeNodeBetweenLayers": "24",
      "elk.spacing.nodeNode": "36",
      "elk.spacing.componentComponent": "60",
      "elk.layered.nodePlacement.strategy": "BRANDES_KOEPF",
      "elk.aspectRatio": "1.6",
      "elk.padding": "[top=40,left=40,bottom=40,right=40]",
    },
    children: boxes.map((b) => ({ id: b.id, width: b.width, height: b.height })),
    // Self-references are drawn as loops by the canvas, not routed.
    edges: links.filter((l) => l.source !== l.target && ids.has(l.source) && ids.has(l.target)).map((l) => ({ id: l.id, sources: [l.source], targets: [l.target] })),
  };
  running++;
  let res: ElkNode;
  try {
    res = await elk.layout(input);
  } finally {
    running--;
    releaseWorkerLater();
  }
  const out: Layout = {
    pos: new Map((res.children ?? []).map((c) => [c.id, { x: c.x ?? 0, y: c.y ?? 0 }])),
    routes: new Map(
      (res.edges ?? []).map((e) => {
        const s = e.sections?.[0];
        return [e.id, s ? [s.startPoint, ...(s.bendPoints ?? []), s.endPoint] : []];
      }),
    ),
    width: res.width ?? 0,
    height: res.height ?? 0,
  };
  remember(key, out);
  return out;
}

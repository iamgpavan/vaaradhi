/** Reads PostgreSQL's text EXPLAIN output into a tree, with each step's own share of the work. */

export interface PlanNode {
  /** Position in the text, used as a key. */
  id: number;
  /** "Seq Scan on orders o". */
  title: string;
  /** What the step feeds when it isn't a plain input: "InitPlan 1", "CTE big". */
  role?: string;
  /** Conditions, sort keys, buffers…, as printed. */
  details: string[];
  /** Planner's total cost and rows (per loop). */
  cost: number;
  planRows: number;
  /** Only with ANALYZE; time and rows are averages per loop. */
  actual?: { ms?: number; rows: number; loops: number };
  neverRun: boolean;
  children: PlanNode[];
  /** A CTE or InitPlan: whether that step reads its result. */
  reads?: (n: PlanNode) => boolean;
  /** Work done by this step alone: ms in an analyzed plan, else planner cost. */
  self: number;
  /** `self` as a part of the whole plan, 0 to 1. */
  share: number;
  notes: PlanNote[];
}

export interface PlanNote {
  text: string;
  /** Worth a look, rather than just information. */
  warn: boolean;
}

export interface Plan {
  root: PlanNode;
  /** `self` is measured time (true) or planner cost. */
  timed: boolean;
  /** Planning time, execution time, triggers… */
  summary: string[];
}

const NODE =
  /^(\s*)(->\s+)?(\S.*?)  \(cost=[\d.]+\.\.([\d.]+) rows=([\d.]+) width=\d+\)(?: \((?:actual (?:time=[\d.]+\.\.([\d.]+) )?rows=([\d.]+) loops=(\d+)|(never executed))\))?\s*$/;
const ROLE = /^(\s+)((?:InitPlan|SubPlan) \d+.*|CTE .+)$/;

/** The plan as a tree, or null when the text isn't a plan this can read. */
export function parsePlan(lines: string[]): Plan | null {
  const stack: { indent: number; node: PlanNode }[] = [];
  let root: PlanNode | undefined;
  let role: { indent: number; text: string } | undefined;
  const summary: string[] = [];
  lines.forEach((line, id) => {
    const m = NODE.exec(line);
    // Only the root has no arrow; anything else like it is text inside a condition.
    if (m && (root ? m[2] : !m[2])) {
      const indent = m[1].length;
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
      const node: PlanNode = {
        id,
        title: m[3],
        role: role && role.indent < indent ? role.text.replace(/ \(returns .*\)$/, "") : undefined,
        reads: role && role.indent < indent ? readerOf(role.text) : undefined,
        details: [],
        cost: Number(m[4]),
        planRows: Number(m[5]),
        actual: m[7] != null ? { ms: m[6] != null ? Number(m[6]) : undefined, rows: Number(m[7]), loops: Number(m[8]) } : undefined,
        neverRun: !!m[9],
        children: [],
        self: 0,
        share: 0,
        notes: [],
      };
      role = undefined;
      if (root) (stack[stack.length - 1]?.node ?? root).children.push(node);
      else root = node;
      stack.push({ indent, node });
      return;
    }
    if (!root) return;
    const r = ROLE.exec(line);
    if (r) {
      role = { indent: r[1].length, text: r[2] };
      // Its owner is the step it is printed under, not the last one read.
      while (stack.length > 1 && stack[stack.length - 1].indent >= role.indent) stack.pop();
      return;
    }
    if (summary.length || /^(Planning|Execution|Trigger|JIT|Settings|Query Identifier)\b/.test(line)) summary.push(line);
    else stack[stack.length - 1].node.details.push(line.trim());
  });
  if (!root) return null;
  const timed = root.actual?.ms != null;
  measure(root, timed);
  const all = flatten(root);
  const whole = all.reduce((n, x) => n + x.self, 0);
  for (const n of all) n.share = whole ? n.self / whole : 0;
  annotate(root, false);
  return { root, timed, summary };
}

export function flatten(n: PlanNode): PlanNode[] {
  return [n, ...n.children.flatMap(flatten)];
}

/** Total work of a step and its inputs; `processes` share a parallel step's loops. */
function measure(root: PlanNode, timed: boolean) {
  const total = new Map<PlanNode, number>();
  const visit = (n: PlanNode, processes: number) => {
    total.set(n, timed ? ((n.actual?.ms ?? 0) * (n.actual?.loops ?? 0)) / processes : n.cost * (n.role?.startsWith("SubPlan") ? 0 : 1));
    const launched = /^Gather/.test(n.title) ? Number(detail(n, "Workers Launched") ?? 0) : 0;
    n.children.forEach((c) => visit(c, launched ? launched + 1 : processes));
  };
  visit(root, 1);
  const all = flatten(root);
  // A CTE or InitPlan is printed under one step but runs when another first reads
  // it, so its measured time is inside the reader's, not the owner's.
  const readers = new Map<PlanNode, PlanNode[]>();
  if (timed) for (const n of all) if (n.reads) readers.set(n, all.filter((x) => x !== n && n.reads!(x)));
  for (const n of all) {
    const inputs = n.children.filter((c) => !readers.get(c)?.length);
    n.self = Math.max(0, total.get(n)! - inputs.reduce((s, c) => s + total.get(c)!, 0));
  }
  for (const [n, by] of readers) {
    // Which one read it first isn't printed; it is the one that took longest.
    const first = by.sort((a, b) => b.self - a.self)[0];
    if (first) first.self = Math.max(0, first.self - total.get(n)!);
  }
}

/** For a CTE or InitPlan: tells which steps read its result. */
function readerOf(role: string): ((n: PlanNode) => boolean) | undefined {
  if (role.startsWith("CTE ")) {
    const scan = `CTE Scan on ${role.slice(4)}`;
    return (n) => n.title === scan || n.title.startsWith(`${scan} `);
  }
  const init = /^InitPlan \d+/.exec(role)?.[0];
  if (!init) return;
  // Conditions name it "$2" up to PostgreSQL 16 and "(InitPlan 3).col1" since 17.
  const params = /\(returns (.*)\)/.exec(role)?.[1].split(",") ?? [];
  return (n) => n.details.some((d) => d.includes(`(${init}).`) || params.some((p) => new RegExp(`\\${p}(?!\\d)`).test(d)));
}

function detail(n: PlanNode, key: string): string | undefined {
  return n.details.find((d) => d.startsWith(`${key}: `))?.slice(key.length + 2);
}

/** Rows a step returned in all, or the planner's guess when it wasn't run. */
export function totalRows(n: PlanNode): number {
  return n.actual ? Math.round(n.actual.rows * n.actual.loops) : n.planRows;
}

const count = (n: number) => Math.round(n).toLocaleString();

/** `limited`: a LIMIT above may stop this step early, so fewer rows than planned is normal. */
function annotate(n: PlanNode, limited: boolean) {
  const note = (text: string, warn = true) => n.notes.push({ text, warn });
  const removed = Number(detail(n, "Rows Removed by Filter") ?? 0);
  if (n.actual) {
    const { rows, loops } = n.actual;
    const [read, kept] = [(rows + removed) * loops, rows * loops];
    if (removed * loops >= 10_000 && removed >= 10 * rows) note(`Reads ${count(read)} rows to keep ${count(kept)}`);
    const [low, high] = [Math.min(rows, n.planRows), Math.max(rows, n.planRows)];
    const stopped = limited && rows < n.planRows;
    if (high >= 100 && high >= 10 * Math.max(1, low) && !stopped) note(`Planner expected ${count(n.planRows)} rows, got ${count(rows)}${loops > 1 ? " per loop" : ""}`);
  }
  if (n.details.some((d) => /Sort Method: external/.test(d))) note("Sorted on disk");
  if (/^(Parallel )?Hash$/.test(n.title) && Number(/Batches: (\d+)/.exec(n.details.join("\n"))?.[1] ?? 1) > 1) note("Hash table spilled to disk");
  if (/^HashAggregate|HashAggregate$/.test(n.title) && n.details.some((d) => /Disk Usage: /.test(d))) note("Grouped on disk");
  if (/^(Parallel )?Seq Scan/.test(n.title)) note("Full table scan", false);
  if (n.neverRun) note("Never run", false);
  const below = limited || /^Limit$/.test(n.title);
  n.children.forEach((c) => annotate(c, below));
}

import { describe, expect, it } from "vitest";
import { MAX_COLUMNS, boxHeight, buildGraph, type GraphEdge, type SchemaGraph } from "../pg/diagram/graph";

const t = (name: string, cols = 2) => ({
  schema: "public",
  name,
  kind: "table" as const,
  columns: Array.from({ length: cols }, (_, i) => ({ name: i ? `c${i}` : "id", type: "int", pk: i === 0, nullable: false })),
});
const fk = (from: string, to: string, toSchema = "public"): GraphEdge => ({
  name: `${from}_${to}_fk`,
  fromSchema: "public",
  fromTable: from,
  fromColumns: [`${to}_id`],
  toSchema,
  toTable: to,
  toColumns: ["id"],
});

// a -> b -> c -> d, plus e on its own and a link out to auth.users.
const graph: SchemaGraph = {
  tables: [t("a"), t("b"), t("c"), t("d"), t("e")],
  edges: [fk("a", "b"), fk("b", "c"), fk("c", "d"), fk("a", "users", "auth")],
  truncated: false,
};
const ids = (g: ReturnType<typeof buildGraph>) => g.boxes.map((b) => b.id).sort();

describe("schema diagram graph", () => {
  it("draws every table, with other schemas' tables as header-only boxes", () => {
    const g = buildGraph(graph);
    expect(ids(g)).toEqual(["auth.users", "public.a", "public.b", "public.c", "public.d", "public.e"]);
    expect(g.links).toHaveLength(4);
    const ext = g.boxes.find((b) => b.id === "auth.users")!;
    expect(ext.external).toBe(true);
    expect(ext.table.columns).toHaveLength(0);
    expect([...g.boxes.find((b) => b.id === "public.a")!.fk].sort()).toEqual(["b_id", "users_id"]);
  });

  it("focus keeps the table and neighbours within the hop count, in both directions", () => {
    expect(ids(buildGraph(graph, "public.b", 1))).toEqual(["public.a", "public.b", "public.c"]);
    expect(ids(buildGraph(graph, "public.b", 2))).toEqual(["auth.users", "public.a", "public.b", "public.c", "public.d"]);
    const g = buildGraph(graph, "public.b", 1);
    expect(g.links.map((l) => l.edge.name).sort()).toEqual(["a_b_fk", "b_c_fk"]);
    expect(ids(buildGraph(graph, "public.e", 2))).toEqual(["public.e"]);
  });

  it("caps drawn columns so huge tables stay a sensible size", () => {
    expect(boxHeight(MAX_COLUMNS + 50)).toBe(boxHeight(MAX_COLUMNS) + 22);
  });
});

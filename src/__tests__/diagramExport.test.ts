// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { buildGraph } from "../pg/diagram/graph";
import { diagramSvg } from "../pg/diagram/export";

describe("diagram export", () => {
  it("is well-formed SVG with every table, column and link, names escaped", () => {
    const { boxes, links } = buildGraph({
      tables: [
        { schema: "public", name: "a<b>&c", kind: "table", columns: [{ name: "id", type: "int", pk: true, nullable: false }] },
        { schema: "public", name: "orders", kind: "table", columns: [{ name: "a_id", type: "text", pk: false, nullable: true }] },
      ],
      edges: [{ name: "fk", fromSchema: "public", fromTable: "orders", fromColumns: ["a_id"], toSchema: "public", toTable: "a<b>&c", toColumns: ["id"] }],
      truncated: false,
    });
    const layout = {
      pos: new Map([
        ["public.orders", { x: 40, y: 40 }],
        ["public.a<b>&c", { x: 400, y: 40 }],
      ]),
      routes: new Map([[links[0].id, [{ x: 280, y: 60 }, { x: 400, y: 60 }]]]),
      width: 700,
      height: 200,
    };
    const svg = diagramSvg(layout, boxes, links, false);
    const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
    expect(doc.querySelector("parsererror")).toBeNull();
    const texts = [...doc.querySelectorAll("text")].map((t) => t.textContent);
    expect(texts).toContain("a<b>&c");
    expect(texts).toContain("PK");
    expect(texts).toContain("FK");
    expect(texts).toContain("text?");
    expect(doc.querySelectorAll("path[marker-end]")).toHaveLength(1);
    expect(doc.documentElement.getAttribute("width")).toBe("700");
  });

  it("draws inferred links dashed", () => {
    const { boxes, links } = buildGraph({
      tables: [
        { schema: "app", name: "users", kind: "table", columns: [{ name: "_id", type: "objectId", pk: true, nullable: false }] },
        { schema: "app", name: "orders", kind: "table", columns: [{ name: "user_id", type: "objectId", pk: false, nullable: false }] },
      ],
      edges: [{ name: "user_id", fromSchema: "app", fromTable: "orders", fromColumns: ["user_id"], toSchema: "app", toTable: "users", toColumns: ["_id"], inferred: true }],
      truncated: false,
    });
    const layout = { pos: new Map([["app.orders", { x: 0, y: 0 }], ["app.users", { x: 300, y: 0 }]]), routes: new Map([[links[0].id, [{ x: 240, y: 20 }, { x: 300, y: 20 }]]]), width: 600, height: 100 };
    expect(diagramSvg(layout, boxes, links, true)).toContain('stroke-dasharray="5 4"');
  });
});

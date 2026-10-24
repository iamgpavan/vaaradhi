// @vitest-environment jsdom
// Tauri runs the app with `freezePrototype: true`. Libraries that assign
// `x.constructor = …` on plain objects (d3-color, via React Flow) throw there,
// crashing the tab. Load and draw the diagram under the same conditions.
import { describe, expect, it } from "vitest";

describe("diagram under Tauri's frozen prototypes", () => {
  it("loads and draws", async () => {
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    Object.freeze(Object.prototype);

    const { act, render } = await import("@testing-library/react");
    await import("../pg/diagram/DiagramDoc");
    const { Canvas } = await import("../pg/diagram/Canvas");
    const { buildGraph } = await import("../pg/diagram/graph");

    const { boxes, links } = buildGraph({
      tables: [
        { schema: "public", name: "users", kind: "table", columns: [{ name: "id", type: "int", pk: true, nullable: false }] },
        { schema: "public", name: "orders", kind: "table", columns: [{ name: "user_id", type: "int", pk: false, nullable: false }] },
      ],
      edges: [{ name: "fk", fromSchema: "public", fromTable: "orders", fromColumns: ["user_id"], toSchema: "public", toTable: "users", toColumns: ["id"] }],
      truncated: false,
    });
    const layout = {
      pos: new Map([
        ["public.orders", { x: 0, y: 0 }],
        ["public.users", { x: 400, y: 0 }],
      ]),
      routes: new Map([[links[0].id, [{ x: 240, y: 20 }, { x: 400, y: 20 }]]]),
      width: 640,
      height: 100,
    };
    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(<Canvas layout={layout} boxes={boxes} links={links} onSelect={() => {}} onOpen={() => {}} renderBox={(b) => <span>{b.table.name}</span>} describe={() => "fk"} />);
    });
    expect(view!.container.querySelectorAll(".erd-edge")).toHaveLength(1);
    expect(view!.container.querySelector("path.erd-edge-line")!.getAttribute("d")).toBe("M240,20 L400,20");
  });
});

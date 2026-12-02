// @vitest-environment jsdom
import { memo } from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

// Count renders of the sidebar tree and of table tabs; memo mirrors the real components.
const counts = { tree: 0, table: 0 };
vi.mock("../Tree", () => ({
  pathId: (p: string[]) => p.join("\u0000"),
  Tree: memo(() => {
    counts.tree++;
    return <div className="tree" />;
  }),
}));
vi.mock("../pg/TableDoc", () => ({
  TableDoc: () => {
    counts.table++;
    return <div className="table-doc" />;
  },
}));

import { SqlConnection } from "../pg/SqlConnection";
import { SessionClient } from "../session";
import { Parking } from "../warm";
import type { SessionInfo } from "../api";

const info = (database: string): SessionInfo => ({ sessionId: `s-${database}`, engine: "postgres", server: "PostgreSQL 16", database, readOnly: false });

describe("render scope", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    invoke.mockImplementation(async () => []);
    localStorage.clear();
    counts.tree = counts.table = 0;
  });

  it("typing in a query tab re-renders neither the tree nor other tabs, and writes nothing to storage", async () => {
    const app = new SessionClient(info("app"), "p1", () => {});
    const parking = new Parking();
    parking.park("p1", {
      clients: { app },
      focusDb: "app",
      docs: [
        { id: "t1", db: "app", kind: "table", schema: "public", table: "users" },
        { id: "q1", db: "app", kind: "query", title: "Query 1", sql: "" },
      ],
      active: "t1",
      queryCount: 1,
      open: [],
    });
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = render(<SqlConnection profileId="p1" initial={app} visible makeClient={(i) => new SessionClient(i, "p1", () => {})} onSummary={() => {}} parking={parking} />);
    });
    // Mount the query tab too (tabs mount on first activation), then type in it.
    await act(async () => {
      fireEvent.mouseDown(v.getAllByRole("tab")[1], { button: 0 });
    });
    expect(counts.tree).toBeGreaterThan(0);
    expect(counts.table).toBeGreaterThan(0);
    const before = { ...counts };
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const editor = v.container.querySelector<HTMLTextAreaElement>(".tab-body:not([hidden]) textarea")!;
    for (const text of ["s", "se", "sel", "select 1"]) {
      await act(async () => {
        fireEvent.change(editor, { target: { value: text } });
      });
    }
    expect(editor.value).toBe("select 1");
    expect(counts).toEqual(before);
    expect(setItem.mock.calls.filter(([k]) => k === "vaaradhi.docs.v1")).toHaveLength(0);
    setItem.mockRestore();
  });
});

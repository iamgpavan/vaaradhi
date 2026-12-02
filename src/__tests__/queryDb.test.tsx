// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import { SqlConnection } from "../pg/SqlConnection";
import { SessionClient } from "../session";
import { Parking } from "../warm";
import type { SessionInfo } from "../api";

const info = (database: string): SessionInfo => ({ sessionId: `s-${database}`, engine: "postgres", server: "PostgreSQL 16", database, readOnly: false });

describe("query tab database", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    invoke.mockImplementation(async (cmd: string, args?: { op?: { op: string } }) =>
      cmd === "session_call" ? (args?.op?.op === "databases" ? [{ name: "app", current: true }, { name: "other", current: false }] : []) : undefined,
    );
    localStorage.clear();
  });

  it("shows the database a query runs on at the top and switches it from the picker", async () => {
    const app = new SessionClient(info("app"), "p1", () => {});
    const other = new SessionClient(info("other"), "p1", () => {});
    const parking = new Parking();
    parking.park("p1", {
      clients: { app, other },
      focusDb: "other",
      docs: [{ id: "q1", db: "app", kind: "query", title: "Query 1", sql: "select 1" }],
      active: "q1",
      queryCount: 1,
      open: ["app", "other"],
    });
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<SqlConnection profileId="p1" initial={app} visible makeClient={(i) => new SessionClient(i, "p1", () => {})} onSummary={() => {}} parking={parking} />);
    });
    const btn = () => view.container.querySelector(".query-bar .run-on-btn");
    expect(btn()?.textContent).toContain("app");
    expect(view.queryByRole("button", { name: /Use other/ })).toBeNull();

    await act(async () => {
      fireEvent.click(btn()!);
    });
    const item = await view.findByText("other", { selector: ".palette-name" });
    await act(async () => {
      fireEvent.click(item);
    });
    expect(btn()?.textContent).toContain("other");
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "open_session")).toHaveLength(0);
  });
});

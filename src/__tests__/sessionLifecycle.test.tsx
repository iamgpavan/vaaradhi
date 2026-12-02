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
const opens = () => invoke.mock.calls.filter(([c]) => c === "open_session");
const closes = () => invoke.mock.calls.filter(([c]) => c === "close_session");

describe("SQL connection sessions across unmount", () => {
  let release: ((v: SessionInfo) => void) | undefined;
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    release = undefined;
    invoke.mockImplementation((cmd: string, args?: { database?: string }) => {
      if (cmd === "open_session") return new Promise((r) => (release = () => r(info(args?.database ?? "?"))));
      return Promise.resolve(cmd === "session_call" ? [] : undefined);
    });
    localStorage.clear();
  });

  const mount = (parking: Parking, app: SessionClient) =>
    render(<SqlConnection profileId="p1" initial={app} visible makeClient={(i) => new SessionClient(i, "p1", () => {})} onSummary={() => {}} parking={parking} />);

  it("a session that finishes opening after unmount reaches the remounted view, without opening another", async () => {
    const app = new SessionClient(info("app"), "p1", () => {});
    const parking = new Parking();
    // Parked with a tab on db2 whose session never arrived.
    parking.park("p1", { clients: { app }, focusDb: "app", docs: [{ id: "q2", db: "db2", kind: "query", title: "Query 2", sql: "" }], active: "q2", queryCount: 2 });
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = mount(parking, app);
    });
    expect(opens()).toHaveLength(1); // the missing session is requested on remount
    v.unmount(); // evicted again before it arrives
    await act(async () => release!(info("db2")));
    await act(async () => {
      v = mount(parking, app);
    });
    expect(opens()).toHaveLength(1);
    expect(v.container.textContent).not.toMatch(/Connecting to db2/);
  });

  it("switching a query tab's database releases the old session when nothing else uses it", async () => {
    invoke.mockImplementation(async (cmd: string, args?: { op?: { op: string } }) =>
      cmd === "session_call" ? (args?.op?.op === "databases" ? [{ name: "app", current: true }, { name: "analytics", current: false }] : []) : undefined,
    );
    localStorage.setItem("vaaradhi.expanded.v1", JSON.stringify({ p1: [] }));
    const app = new SessionClient(info("app"), "p1", () => {});
    const analytics = new SessionClient(info("analytics"), "p1", () => {});
    const parking = new Parking();
    parking.park("p1", { clients: { app, analytics }, focusDb: "app", docs: [{ id: "q1", db: "analytics", kind: "query", title: "Query 1", sql: "" }], active: "q1", queryCount: 1, open: [] });
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = mount(parking, app);
    });
    await act(async () => {
      fireEvent.click(v.container.querySelector(".run-on-btn")!);
    });
    const item = await v.findByText("app", { selector: ".palette-name" });
    await act(async () => {
      fireEvent.click(item);
    });
    expect(closes()).toEqual([["close_session", { sessionId: "s-analytics" }]]);
  });
});

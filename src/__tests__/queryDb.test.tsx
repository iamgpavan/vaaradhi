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
    invoke.mockImplementation(async (cmd: string) => (cmd === "session_call" ? [] : undefined));
    localStorage.clear();
  });

  it("shows which database a query runs on and can switch it to the sidebar's", async () => {
    const app = new SessionClient(info("app"), "p1", () => {});
    const other = new SessionClient(info("other"), "p1", () => {});
    const parking = new Parking();
    parking.park("p1", {
      clients: { app, other },
      sideDb: "other",
      docs: [{ id: "q1", db: "app", kind: "query", title: "Query 1", sql: "select 1" }],
      active: "q1",
      queryCount: 1,
    });
    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(<SqlConnection profileId="p1" initial={app} visible makeClient={(i) => new SessionClient(i, "p1", () => {})} onSummary={() => {}} parking={parking} />);
    });
    const chip = () => view!.container.querySelector(".db-chip");
    expect(chip()?.textContent).toContain("app");
    expect(chip()?.classList.contains("differs")).toBe(true);

    await act(async () => {
      fireEvent.click(view!.getByRole("button", { name: /Use other/ }));
    });
    expect(chip()?.textContent).toContain("other");
    expect(chip()?.classList.contains("differs")).toBe(false);
    expect(view!.queryByRole("button", { name: /Use other/ })).toBeNull();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "open_session")).toHaveLength(0);
  });
});

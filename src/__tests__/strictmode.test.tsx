// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import { SqlConnection } from "../pg/SqlConnection";
import { SessionClient } from "../session";
import type { SessionInfo } from "../api";

const info: SessionInfo = { sessionId: "s1", engine: "postgres", server: "PostgreSQL 16", database: "app", readOnly: true };

describe("connection views under StrictMode", () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockImplementation(async (cmd: string) => (cmd === "session_call" ? [] : undefined));
    localStorage.clear();
  });

  it("never closes the session it was given just by mounting (regression: 'connection closed')", async () => {
    const client = new SessionClient(info, "p1", () => {});
    await act(async () => {
      render(
        <StrictMode>
          <SqlConnection profileId="p1" initial={client} visible makeClient={(i) => new SessionClient(i, "p1", () => {})} onSummary={() => {}} />
        </StrictMode>,
      );
    });
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "close_session")).toHaveLength(0);
  });

  it("restores remembered tabs exactly once", async () => {
    localStorage.setItem("vaaradhi.docs.v1", JSON.stringify({ p1: [{ db: "app", kind: "table", schema: "public", table: "users" }] }));
    const client = new SessionClient(info, "p1", () => {});
    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(
        <StrictMode>
          <SqlConnection profileId="p1" initial={client} visible makeClient={(i) => new SessionClient(i, "p1", () => {})} onSummary={() => {}} />
        </StrictMode>,
      );
    });
    expect(view!.getAllByRole("tab").filter((t) => t.textContent?.includes("users"))).toHaveLength(1);
  });
});

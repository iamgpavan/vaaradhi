// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import { SqlConnection } from "../pg/SqlConnection";
import { SessionClient } from "../session";
import { Parking } from "../warm";
import type { SessionInfo } from "../api";

const info: SessionInfo = { sessionId: "s1", engine: "postgres", server: "PostgreSQL 16", database: "app", readOnly: true };

describe("connection views under StrictMode", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    invoke.mockImplementation(async (cmd: string) => (cmd === "session_call" ? [] : undefined));
    localStorage.clear();
  });

  it("never closes the session it was given just by mounting (regression: 'connection closed')", async () => {
    const client = new SessionClient(info, "p1", () => {});
    await act(async () => {
      render(
        <StrictMode>
          <SqlConnection profileId="p1" initial={client} visible makeClient={(i) => new SessionClient(i, "p1", () => {})} onSummary={() => {}} parking={new Parking()} />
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
          <SqlConnection profileId="p1" initial={client} visible makeClient={(i) => new SessionClient(i, "p1", () => {})} onSummary={() => {}} parking={new Parking()} />
        </StrictMode>,
      );
    });
    expect(view!.getAllByRole("tab").filter((t) => t.textContent?.includes("users"))).toHaveLength(1);
  });

  it("opens Overview first for engines that support it, and never remembers it", async () => {
    const client = new SessionClient(info, "p1", () => {});
    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(
        <StrictMode>
          <SqlConnection profileId="p1" initial={client} visible makeClient={(i) => new SessionClient(i, "p1", () => {})} onSummary={() => {}} parking={new Parking()} />
        </StrictMode>,
      );
    });
    const tabs = view!.getAllByRole("tab");
    expect(tabs[0].textContent).toContain("Overview");
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    expect(tabs.filter((t) => t.textContent?.includes("Overview"))).toHaveLength(1);
    const saved = JSON.parse(localStorage.getItem("vaaradhi.docs.v1") ?? "{}").p1;
    expect(saved.some((d: { kind: string }) => d.kind === "overview")).toBe(false);
  });
});

describe("evicted connection views", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    invoke.mockImplementation(async (cmd: string) => (cmd === "session_call" ? [] : undefined));
    localStorage.clear();
  });

  it("come back with the same tabs and query text, without opening or closing sessions", async () => {
    const parking = new Parking();
    const client = new SessionClient(info, "p1", () => {});
    const make = (i: SessionInfo) => new SessionClient(i, "p1", () => {});
    let first: ReturnType<typeof render> | undefined;
    await act(async () => {
      first = render(<SqlConnection profileId="p1" initial={client} visible makeClient={make} onSummary={() => {}} parking={parking} />);
    });
    const before = first!.getAllByRole("tab").map((t) => t.textContent);
    first!.unmount();
    const snap = parking.get<{ docs: { kind: string; sql?: string }[] }>("p1");
    expect(snap?.docs.find((d) => d.kind === "query")?.sql).toBe("SELECT now();");
    invoke.mockClear();
    let second: ReturnType<typeof render> | undefined;
    await act(async () => {
      second = render(<SqlConnection profileId="p1" initial={client} visible makeClient={make} onSummary={() => {}} parking={parking} />);
    });
    expect(second!.getAllByRole("tab").map((t) => t.textContent)).toEqual(before);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "open_session" || cmd === "close_session")).toHaveLength(0);
  });
});

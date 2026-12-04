// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import { SessionTabs } from "../SessionTabs";
import { SessionClient } from "../session";
import { Parking } from "../warm";
import type { SessionInfo } from "../api";

const info: SessionInfo = { sessionId: "s1", engine: "redis", server: "Redis 7", database: "0", readOnly: true };

describe("Redis connection", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    invoke.mockImplementation(async (cmd: string) => (cmd === "session_call" ? { keys: [], cursor: "0" } : undefined));
    localStorage.clear();
  });

  it("puts the Keys/Overview/INFO/Slow log switch in the connection's single tab row", async () => {
    const client = new SessionClient(info, "p1", () => {});
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<SessionTabs profileId="p1" initial={client} visible makeClient={(i) => new SessionClient(i, "p1", () => {})} onSummary={() => {}} parking={new Parking()} />);
    });
    const slot = view.container.querySelector(".tabstrip .tabbar-slot")!;
    // The Redis view is a lazy chunk.
    await waitFor(() => expect(slot.textContent).toContain("Keys"));
    expect(slot.textContent).toContain("Slow log");
    expect(view.container.querySelectorAll(".redis-ws > .doc-toolbar")).toHaveLength(0);
  });
});

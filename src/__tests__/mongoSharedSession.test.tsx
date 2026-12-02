// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import { SessionTabs } from "../SessionTabs";
import { SessionClient } from "../session";
import { Parking } from "../warm";
import type { SessionInfo } from "../api";

const info: SessionInfo = { sessionId: "m1", engine: "mongo", server: "MongoDB 8", database: null, readOnly: true };
const calls = (cmd: string) => invoke.mock.calls.filter(([c]) => c === cmd);

describe("MongoDB tabs", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    invoke.mockImplementation(async (cmd: string) => (cmd === "session_call" ? [] : undefined));
    localStorage.clear();
  });

  it("share one backend session; closing a tab keeps it open for the others", async () => {
    const make = (i: SessionInfo) => new SessionClient(i, "p1", () => {});
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = render(<SessionTabs profileId="p1" initial={make(info)} visible makeClient={make} onSummary={() => {}} parking={new Parking()} />);
    });
    await act(async () => fireEvent.click(v.container.querySelector(".tab-new")!));
    await act(async () => fireEvent.click(v.container.querySelector(".tab-new")!));
    await waitFor(() => expect(v.container.querySelectorAll(".tab-label")).toHaveLength(3));
    expect(calls("open_session")).toHaveLength(0);

    await act(async () => fireEvent.click(v.getAllByRole("button", { name: "Close tab" })[0]));
    await act(async () => fireEvent.click(v.getAllByRole("button", { name: "Close tab" })[0]));
    // One tab left on the shared session: nothing closed yet (the last tab stays until Disconnect).
    expect(calls("close_session")).toHaveLength(0);
  });
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import { splitControls, Visible } from "../Visible";
import { SessionTabs } from "../SessionTabs";
import { SessionClient } from "../session";
import { Parking } from "../warm";
import type { SessionInfo } from "../api";

afterEach(() => cleanup());

describe("control characters", () => {
  it("are split out, tabs and newlines kept as text", () => {
    expect(splitControls("plain\ttext\n")).toEqual([{ text: "plain\ttext\n" }]);
    expect(splitControls('user_id\u0012:5\u007f')).toEqual([{ text: "user_id" }, { text: "\u0012", control: true }, { text: ":5" }, { text: "\u007f", control: true }]);
  });

  it("render as visible escapes, not missing-glyph boxes", () => {
    const v = render(<Visible text={"a\u0012b\u0000"} />);
    expect(v.container.textContent).toBe("a\\x12b\\x00");
    expect(v.container.querySelectorAll(".ctl-char")).toHaveLength(2);
  });
});

describe("tab labels", () => {
  it("number tabs that are on the same database", async () => {
    const info: SessionInfo = { sessionId: "s1", engine: "redis", server: "Redis 7", database: "0", readOnly: true };
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "session_call") return { keys: [], cursor: "0" };
      if (cmd === "open_session") return { ...info, sessionId: "s2" };
      return undefined;
    });
    localStorage.clear();
    const make = (i: SessionInfo) => new SessionClient(i, "p1", () => {});
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = render(<SessionTabs profileId="p1" initial={make(info)} visible makeClient={make} onSummary={() => {}} parking={new Parking()} />);
    });
    await act(async () => fireEvent.click(v.container.querySelector(".tab-new")!));
    await waitFor(() => expect(v.container.querySelectorAll(".tab-label")).toHaveLength(2));
    const labels = [...v.container.querySelectorAll(".tab-label")].map((l) => l.textContent);
    expect(labels[0]).not.toContain("·");
    expect(labels[1]).toBe(`${labels[0]} · 2`);
  });
});

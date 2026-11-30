// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
const channels: { onmessage?: (e: unknown) => void }[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...a: unknown[]) => invoke(...a),
  Channel: class {
    onmessage?: (e: unknown) => void;
    constructor() {
      channels.push(this);
    }
  },
}));

import type { LiveMsg, LiveSpec } from "../api";
import { appendCapped, parseTopics, useLive } from "../live";
import { SessionClient } from "../session";
import { PubSub } from "../workspace/RedisLive";

const client = () => new SessionClient({ sessionId: "s1", engine: "redis", server: "Redis 7", database: "0", readOnly: true }, "p1", () => {});
const calls = (cmd: string) => invoke.mock.calls.filter(([c]) => c === cmd);

function Probe({ c, spec, running, onMsg }: { c: SessionClient; spec: LiveSpec | null; running: boolean; onMsg?: (m: LiveMsg[]) => void }) {
  const s = useLive(c, spec, running, onMsg ?? (() => {}));
  return <span data-testid="status">{s.status}</span>;
}

describe("live helpers", () => {
  it("keeps the newest messages first and caps the list", () => {
    expect(appendCapped([3, 2, 1], [4, 5], 4)).toEqual([5, 4, 3, 2]);
    expect(appendCapped([1, 2], [3], 2, false)).toEqual([2, 3]);
    const same = [1];
    expect(appendCapped(same, [])).toBe(same);
  });

  it("splits topics into channels and glob patterns", () => {
    expect(parseTopics("orders, events.*  user:? orders [ab]x")).toEqual({ channels: ["orders"], patterns: ["events.*", "user:?", "[ab]x"] });
    expect(parseTopics("   ")).toEqual({ channels: [], patterns: [] });
  });
});

describe("live subscription lifecycle", () => {
  let resolveStart: ((id: string) => void) | undefined;
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    channels.length = 0;
    resolveStart = undefined;
    let n = 0;
    invoke.mockImplementation((cmd: string) => {
      if (cmd === "live_start") return new Promise((r) => (resolveStart = () => r(`live-${++n}`)));
      return Promise.resolve(undefined);
    });
  });

  it("does nothing until a spec is given (off by default)", async () => {
    await act(async () => {
      render(<Probe c={client()} spec={null} running />);
    });
    expect(calls("live_start")).toHaveLength(0);
  });

  it("stops the backend subscription on unmount", async () => {
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = render(<Probe c={client()} spec={{ kind: "watch", key: "k" }} running />);
    });
    await act(async () => resolveStart?.("x"));
    expect(calls("live_start")[0][1]).toMatchObject({ sessionId: "s1", database: "0", spec: { kind: "watch", key: "k" } });
    v.unmount();
    expect(calls("live_stop")).toEqual([["live_stop", { id: "live-1" }]]);
  });

  it("stops a subscription whose start was still in flight at unmount", async () => {
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = render(<Probe c={client()} spec={{ kind: "pubSub", channels: ["a"], patterns: [] }} running />);
    });
    v.unmount();
    expect(calls("live_stop")).toHaveLength(0);
    await act(async () => resolveStart?.("x"));
    expect(calls("live_stop")).toEqual([["live_stop", { id: "live-1" }]]);
  });

  it("pauses by stopping, and a stream resumes after the last entry it saw", async () => {
    const c = client();
    const got: LiveMsg[] = [];
    const spec: LiveSpec = { kind: "stream", key: "s" };
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = render(<Probe c={c} spec={spec} running onMsg={(m) => got.push(...m)} />);
    });
    await act(async () => resolveStart?.("x"));
    await act(async () => {
      channels[0].onmessage?.({ type: "started", mode: "stream" });
      channels[0].onmessage?.({ type: "batch", messages: [{ at: 1, id: "5-0", payload: ["f", "v"] }, { at: 2, id: "6-0", payload: [] }], dropped: 0 });
    });
    expect(v.getByTestId("status").textContent).toBe("live");
    expect(got.map((m) => m.id)).toEqual(["5-0", "6-0"]);

    // A new spec object with the same content must not restart.
    await act(async () => v.rerender(<Probe c={c} spec={{ kind: "stream", key: "s" }} running />));
    expect(calls("live_start")).toHaveLength(1);

    await act(async () => v.rerender(<Probe c={c} spec={spec} running={false} />));
    expect(calls("live_stop")).toEqual([["live_stop", { id: "live-1" }]]);
    expect(v.getByTestId("status").textContent).toBe("paused");

    await act(async () => v.rerender(<Probe c={c} spec={spec} running />));
    expect(calls("live_start")[1][1]).toMatchObject({ spec: { kind: "stream", key: "s", from: "6-0" } });
    // Messages from the stopped channel are ignored.
    await act(async () => channels[0].onmessage?.({ type: "batch", messages: [{ at: 3, id: "7-0", payload: [] }], dropped: 0 }));
    expect(got).toHaveLength(2);
  });

  it("shows backend errors", async () => {
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = render(<Probe c={client()} spec={{ kind: "watch", key: "k" }} running />);
    });
    await act(async () => channels[0].onmessage?.({ type: "error", message: "Redis: connection closed" }));
    expect(v.getByTestId("status").textContent).toBe("error");
  });
});

describe("Pub/Sub view", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    channels.length = 0;
    invoke.mockImplementation((cmd: string) => Promise.resolve(cmd === "live_start" ? "live-9" : undefined));
  });

  it("subscribes only on request, shows pushed messages, and unsubscribes on Stop", async () => {
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = render(<PubSub client={client()} active />);
    });
    expect(calls("live_start")).toHaveLength(0);
    fireEvent.change(v.getByLabelText("Channels or patterns"), { target: { value: "orders events.*" } });
    await act(async () => fireEvent.click(v.getByText("Subscribe")));
    expect(calls("live_start")[0][1]).toMatchObject({ spec: { kind: "pubSub", channels: ["orders"], patterns: ["events.*"] } });
    await act(async () => {
      channels[0].onmessage?.({ type: "started", mode: "pubsub" });
      channels[0].onmessage?.({ type: "batch", messages: [{ at: Date.now(), channel: "orders", payload: '{"id":1}' }], dropped: 3 });
    });
    expect(v.getByRole("status").textContent).toContain("Live");
    expect(v.getByRole("status").textContent).toContain("3 dropped");
    await act(async () => fireEvent.click(v.getByText("Stop")));
    expect(calls("live_stop")).toEqual([["live_stop", { id: "live-9" }]]);
  });

  it("pauses while its connection is not the active one", async () => {
    let v!: ReturnType<typeof render>;
    const c = client();
    await act(async () => {
      v = render(<PubSub client={c} active />);
    });
    fireEvent.change(v.getByLabelText("Channels or patterns"), { target: { value: "a" } });
    await act(async () => fireEvent.click(v.getByText("Subscribe")));
    await act(async () => v.rerender(<PubSub client={c} active={false} />));
    expect(calls("live_stop")).toHaveLength(1);
    await act(async () => v.rerender(<PubSub client={c} active />));
    expect(calls("live_start")).toHaveLength(2);
  });
});

// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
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

import type { LiveSpec } from "../api";
import { trackGap, useLive, type GapTrack, type LiveStatus } from "../live";
import { SessionClient } from "../session";
import { useSelectedKey, useStreamTail } from "../workspace/redisLiveHooks";

const client = () => new SessionClient({ sessionId: "s1", engine: "redis", server: "Redis 7", database: "0", readOnly: true }, "p1", () => {});
const starts = () => invoke.mock.calls.filter(([c]) => c === "live_start").map(([, a]) => (a as { spec: LiveSpec }).spec);

beforeEach(() => {
  cleanup();
  invoke.mockReset();
  channels.length = 0;
  let n = 0;
  invoke.mockImplementation((cmd: string) => Promise.resolve(cmd === "live_start" ? `live-${++n}` : undefined));
});

describe("Pub/Sub gap marker", () => {
  const run = (statuses: LiveStatus[]) => {
    let t: GapTrack = { wasLive: false };
    const gaps: { from: number; at: number }[] = [];
    statuses.forEach((s, i) => {
      const r = trackGap(t, s, i * 10);
      t = r.track;
      if (r.gap) gaps.push({ from: r.gap.from, at: r.gap.at });
    });
    return gaps;
  };

  it("marks the time between leaving and returning to live", () => {
    expect(run(["starting", "live", "paused", "starting", "live"])).toEqual([{ from: 20, at: 40 }]);
  });

  it("does not mark a gap before the first live, or after a user Stop", () => {
    expect(run(["starting", "live"])).toEqual([]);
    expect(run(["starting", "live", "off", "starting", "live"])).toEqual([]);
  });

  it("an error then reconnect counts as a gap too", () => {
    expect(run(["live", "error", "starting", "live"])).toEqual([{ from: 10, at: 30 }]);
  });
});

function LiveProbe({ c, spec, running }: { c: SessionClient; spec: LiveSpec; running: boolean }) {
  useLive(c, spec, running, () => {});
  return null;
}

describe("stream resume id", () => {
  it("resumes from the backend's start id when paused before any entry arrived", async () => {
    const c = client();
    const spec: LiveSpec = { kind: "stream", key: "s" };
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = render(<LiveProbe c={c} spec={spec} running />);
    });
    await act(async () => channels[0].onmessage?.({ type: "started", mode: "stream", from: "10-0" }));
    await act(async () => v.rerender(<LiveProbe c={c} spec={spec} running={false} />));
    await act(async () => v.rerender(<LiveProbe c={c} spec={spec} running />));
    expect(starts()[1]).toMatchObject({ kind: "stream", key: "s", from: "10-0" });
  });
});

function TailProbe({ c, newest }: { c: SessionClient; newest?: string }) {
  useStreamTail(c, "s", true, true, newest);
  return null;
}

describe("stream tail first start", () => {
  it("tails after the newest entry already on screen", async () => {
    const c = client();
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = render(<TailProbe c={c} newest="10-0" />);
    });
    expect(starts()[0]).toMatchObject({ kind: "stream", key: "s", from: "10-0" });
    // The shown entries changing does not restart the tail.
    await act(async () => v.rerender(<TailProbe c={c} newest="12-0" />));
    expect(starts()).toHaveLength(1);
  });
});

function KeyProbe({ c, onReady }: { c: SessionClient; onReady: (h: ReturnType<typeof useSelectedKey<{ key: string }>>) => void }) {
  const h = useSelectedKey<{ key: string }>(c);
  onReady(h);
  return <span data-testid="sel">{h.selected?.key ?? ""}</span>;
}

describe("open key", () => {
  it("a slow live refresh for the previous key does not replace the one just clicked", async () => {
    const c = client();
    const pending: Record<string, (v: unknown) => void> = {};
    vi.spyOn(c, "call").mockImplementation(((op: { key: string }) => new Promise((r) => (pending[op.key] = r))) as never);
    let h!: ReturnType<typeof useSelectedKey<{ key: string }>>;
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = render(<KeyProbe c={c} onReady={(x) => (h = x)} />);
    });
    // A is open and being watched.
    let open: Promise<void>;
    await act(async () => {
      open = h.openKey("A");
      pending.A({ key: "A" });
      await open;
    });
    // A live change starts a refresh of A; meanwhile the user clicks B, which answers first.
    let refresh!: Promise<void>;
    await act(async () => {
      refresh = h.refreshKey("A");
      const b = h.openKey("B");
      pending.B({ key: "B" });
      await b;
    });
    await act(async () => {
      pending.A({ key: "A" });
      await refresh;
    });
    expect(v.getByTestId("sel").textContent).toBe("B");
  });
});

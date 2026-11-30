import { afterEach, describe, expect, it, vi } from "vitest";

const created: { terminated: boolean }[] = [];
const layoutCalls = vi.fn();
vi.mock("elkjs/lib/elk-api", () => ({
  default: class {
    state = { terminated: false };
    constructor() {
      created.push(this.state);
    }
    async layout(input: { children: { id: string }[] }) {
      layoutCalls(input);
      return { children: input.children.map((c) => ({ id: c.id, x: 0, y: 0 })), edges: [], width: 1, height: 1 };
    }
    terminateWorker() {
      this.state.terminated = true;
    }
  },
}));
vi.mock("elkjs/lib/elk-worker.min.js?url", () => ({ default: "worker.js" }));

import { layout, type Box } from "../pg/diagram/graph";

const box = (id: string) => ({ id, width: 10, height: 10 }) as unknown as Box;

afterEach(() => vi.useRealTimers());

describe("diagram layout engine", () => {
  it("releases the ELK worker after idling and caches a bounded number of layouts", async () => {
    vi.useFakeTimers();
    await layout([box("a")], []);
    expect(created).toHaveLength(1);
    await layout([box("a")], []); // cached
    expect(layoutCalls).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(61_000);
    expect(created[0].terminated).toBe(true);

    // Next layout spins up a fresh worker.
    await layout([box("b")], []);
    expect(created).toHaveLength(2);

    // Fill past the cap: the oldest ("a") is evicted and laid out again.
    for (let i = 0; i < 20; i++) await layout([box(`n${i}`)], []);
    const before = layoutCalls.mock.calls.length;
    await layout([box("a")], []);
    expect(layoutCalls.mock.calls.length).toBe(before + 1);
  });
});

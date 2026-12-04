// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, i) => ({ key: i, index: i, start: i * 26 })),
    getTotalSize: () => count * 26,
  }),
}));

import { RedisWorkspace } from "../workspace/RedisWorkspace";
import type { SessionClient } from "../session";

afterEach(() => cleanup());

describe("Redis collection paging", () => {
  it("Load more appends the next page and disappears at the end", async () => {
    const call = vi.fn(async (req: { op: string; cursor?: string }) => {
      if (req.op === "scan") return { cursor: "0", keys: [{ key: "big", kind: "list", ttl: -1 }] };
      if (req.op === "getKey") return { key: "big", type: "list", ttl: -1, size: 3, memory: null, value: ["a", "b"], next: "2" };
      if (req.op === "keyPage") return { items: ["c"], next: null };
      return {};
    });
    const client = { call, drafts: new Map(), cancel: vi.fn(), readOnly: true, prod: false, engine: "redis", status: "ok", info: { sessionId: "r1", engine: "redis", server: "Redis 8", database: "0", readOnly: true } } as unknown as SessionClient;
    const v = render(<RedisWorkspace client={client} />);
    await act(async () => {});
    // The key row: the innermost element whose text is exactly the key name.
    const row = v.getAllByText((_, el) => el?.textContent === "big").pop()!;
    await act(async () => fireEvent.click(row));
    await waitFor(() => expect(v.getByText(/Showing 2 of 3/)).toBeTruthy());

    await act(async () => fireEvent.click(v.getByRole("button", { name: /Load more/ })));
    expect(call).toHaveBeenCalledWith({ op: "keyPage", key: "big", kind: "list", cursor: "2" });
    expect(v.getByText(/Showing 3 of 3/)).toBeTruthy();
    expect(v.queryByRole("button", { name: /Load more/ })).toBeNull();
    expect(v.container.textContent).toContain("c");
  });
});

describe("Redis key scan", () => {
  it("Load more continues the scanned pattern, and a stale reply is dropped", async () => {
    const pending: ((v: unknown) => void)[] = [];
    const call = vi.fn((req: { op: string; pattern?: string; cursor?: string }) => {
      if (req.op !== "scan") return Promise.resolve({});
      if (req.pattern === "slow:*") return new Promise((r) => pending.push(r));
      // A full first page (500 keys) so the scan stops and offers Load more.
      if (req.cursor === "0")
        return Promise.resolve({ cursor: "7", keys: Array.from({ length: 500 }, (_, i) => ({ key: i ? `${req.pattern}-${i}` : `${req.pattern}-first`, type: "string", ttl: -1 })) });
      return Promise.resolve({ cursor: "0", keys: [{ key: `${req.pattern}-more`, type: "string", ttl: -1 }] });
    });
    const client = { call, drafts: new Map(), cancel: vi.fn(), readOnly: true, prod: false, engine: "redis", status: "ok", info: { sessionId: "r1", engine: "redis", server: "Redis 8", database: "0", readOnly: true } } as unknown as SessionClient;
    const v = render(<RedisWorkspace client={client} />);
    await act(async () => {});
    const box = v.getByPlaceholderText(/Pattern/) as HTMLInputElement;
    // Edit the box without scanning, then Load more: still the "*" scan.
    fireEvent.change(box, { target: { value: "user:*" } });
    await act(async () => fireEvent.click(v.getByRole("button", { name: /Load more/ })));
    expect(call).toHaveBeenLastCalledWith({ op: "scan", pattern: "*", cursor: "7", kind: undefined });

    // A slow scan is overtaken by a newer one; its late reply must not land.
    fireEvent.change(box, { target: { value: "slow:*" } });
    await act(async () => fireEvent.submit(box.form!));
    fireEvent.change(box, { target: { value: "fast:*" } });
    await act(async () => fireEvent.submit(box.form!));
    await act(async () => pending[0]({ cursor: "0", keys: [{ key: "stale", type: "string", ttl: -1 }] }));
    expect(v.container.textContent).not.toContain("stale");
    // Grouped by ":" into one "fast" folder holding the newer scan's 500 keys.
    expect(v.getByText("fast")).toBeTruthy();
    expect(v.getByText(/500 loaded/)).toBeTruthy();
  });
});

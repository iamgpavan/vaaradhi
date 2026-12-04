// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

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

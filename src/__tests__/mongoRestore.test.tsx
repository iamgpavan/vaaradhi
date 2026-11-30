// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Documents } from "../workspace/MongoWorkspace";
import type { SessionClient } from "../session";

afterEach(() => cleanup());

describe("Mongo documents restore", () => {
  it("runs the restored filter on mount instead of an empty one", async () => {
    const call = vi.fn(async (_req: unknown) => ({ documents: [], total: 0 }));
    const drafts = new Map<string, unknown>([["mongo:filter:app.orders", '{"status":"failed"}']]);
    const client = { call, drafts } as unknown as SessionClient;
    render(<Documents client={client} target={{ db: "app", collection: "orders" }} types={{}} />);
    await waitFor(() => expect(call).toHaveBeenCalled());
    expect(call.mock.calls[0][0]).toMatchObject({ op: "find", filter: '{"status":"failed"}' });
  });
});

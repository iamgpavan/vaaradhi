import { describe, expect, it, vi } from "vitest";
import { schemaFor } from "../pg/schemaCache";
import type { SessionClient } from "../session";

describe("schema cache", () => {
  it("shares one fetch, but retries after a failure instead of staying empty", async () => {
    const call = vi.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValue([{ schema: "public", name: "users", columns: [] }]);
    const client = { call } as unknown as SessionClient;
    expect(await schemaFor(client)).toEqual([]);
    const [a, b] = await Promise.all([schemaFor(client), schemaFor(client)]);
    expect(a).toEqual([{ schema: "public", name: "users", columns: [] }]);
    expect(b).toBe(a);
    expect(call).toHaveBeenCalledTimes(2);
  });
});

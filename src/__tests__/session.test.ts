import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import { SessionClient } from "../session";
import type { SessionInfo } from "../api";

const info = (id: string, readOnly = true): SessionInfo => ({
  sessionId: id,
  engine: "postgres",
  server: "PostgreSQL 16",
  database: "app",
  readOnly,
});
const lost = { code: "disconnected", message: "connection lost" };

describe("SessionClient", () => {
  beforeEach(() => invoke.mockReset());

  it("reconnects to the same database and retries a read", async () => {
    const c = new SessionClient(info("s1"), "p1", () => {});
    invoke
      .mockRejectedValueOnce(lost) // session_call on dead session
      .mockResolvedValueOnce(info("s2")) // open_session
      .mockResolvedValueOnce({ rows: [] }); // retried call
    await expect(c.call({ op: "browse", path: [] })).resolves.toEqual({ rows: [] });
    expect(invoke).toHaveBeenNthCalledWith(2, "open_session", { id: "p1", database: "app" });
    expect(invoke).toHaveBeenNthCalledWith(3, "session_call", { sessionId: "s2", op: { op: "browse", path: [] } });
    expect(c.status).toBe("ok");
  });

  it("never re-runs a query on a read-write connection", async () => {
    const c = new SessionClient(info("s1", false), "p1", () => {});
    invoke.mockRejectedValueOnce(lost).mockResolvedValueOnce(info("s2", false));
    await expect(c.call({ op: "query", text: "some-write-statement" })).rejects.toMatchObject({ code: "disconnected" });
    expect(invoke).toHaveBeenCalledTimes(2); // no third (retry) call
  });

  it("resends a write when the session had expired (it never reached the database)", async () => {
    const c = new SessionClient(info("s1", false), "p1", () => {});
    invoke
      .mockRejectedValueOnce({ code: "expired", message: "session expired" })
      .mockResolvedValueOnce(info("s2", false))
      .mockResolvedValueOnce({ affected: 1 });
    await expect(c.call({ op: "query", text: "some-write-statement" })).resolves.toEqual({ affected: 1 });
    expect(invoke).toHaveBeenNthCalledWith(3, "session_call", { sessionId: "s2", op: { op: "query", text: "some-write-statement" } });
  });

  it("stops retrying on non-transient errors and reports lost", async () => {
    const c = new SessionClient(info("s1"), "p1", () => {});
    invoke.mockRejectedValueOnce(lost).mockRejectedValueOnce({ code: "unknown_host_key", message: "host key" });
    await expect(c.call({ op: "databases" })).rejects.toMatchObject({ code: "unknown_host_key" });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(c.status).toBe("lost");
  });

  it("collapses concurrent reconnects into one", async () => {
    const c = new SessionClient(info("s1"), "p1", () => {});
    let opens = 0;
    invoke.mockImplementation(async (cmd: string, args?: { sessionId?: string }) => {
      if (cmd === "open_session") {
        opens++;
        return info("s2");
      }
      if (args?.sessionId === "s1") throw lost;
      return "ok";
    });
    await Promise.all([c.call({ op: "databases" }), c.call({ op: "databases" }), c.call({ op: "databases" })]);
    expect(opens).toBe(1);
  });

  it("passes other errors straight through", async () => {
    const c = new SessionClient(info("s1"), "p1", () => {});
    invoke.mockRejectedValueOnce({ code: "connection", message: "syntax error" });
    await expect(c.call({ op: "query", text: "selec" })).rejects.toMatchObject({ message: "syntax error" });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

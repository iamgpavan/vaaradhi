import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import { queryWithConfirm } from "../useConfirm";
import { SessionClient } from "../session";

const client = () => new SessionClient({ sessionId: "s1", engine: "sqlite", server: "SQLite", database: "main", readOnly: false }, "p1", () => {});
const needs = { code: "needs_confirmation", message: "This statement affects every row (no WHERE clause). Confirm to run it." };

describe("queryWithConfirm", () => {
  beforeEach(() => invoke.mockReset());

  it("resends with confirmed=true only after the user agrees", async () => {
    invoke.mockRejectedValueOnce(needs).mockResolvedValueOnce({ affected: 3 });
    const confirm = vi.fn().mockResolvedValue(true);
    await expect(queryWithConfirm(client(), "wipe-all-rows", confirm)).resolves.toEqual({ affected: 3 });
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ detail: "wipe-all-rows" }));
    expect(invoke).toHaveBeenLastCalledWith("session_call", { sessionId: "s1", op: { op: "query", text: "wipe-all-rows", confirmed: true } });
  });

  it("sends nothing more when the user cancels", async () => {
    invoke.mockRejectedValueOnce(needs);
    await expect(queryWithConfirm(client(), "wipe-all-rows", async () => false)).rejects.toMatchObject({ code: "cancelled" });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("does not prompt for ordinary errors", async () => {
    invoke.mockRejectedValueOnce({ code: "connection", message: "syntax error" });
    const confirm = vi.fn();
    await expect(queryWithConfirm(client(), "selec", confirm)).rejects.toMatchObject({ message: "syntax error" });
    expect(confirm).not.toHaveBeenCalled();
  });
});

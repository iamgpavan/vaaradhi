// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));

import { QueryDoc } from "../pg/QueryDoc";
import { SessionClient } from "../session";

describe("pin & compare in a query tab", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
  });

  it("pins a result and compares the next run with it", async () => {
    let n = 0;
    invoke.mockImplementation(async (cmd: string, args?: { op?: { op: string } }) => {
      if (cmd !== "session_call" || args?.op?.op !== "query") return [];
      n++;
      return { columns: ["id", "v"], rows: n === 1 ? [["1", "a"], ["2", "b"]] : [["1", "a"], ["2", "B"], ["3", "c"]], rowCount: n === 1 ? 2 : 3, truncated: false, affected: null, elapsedMs: 1 };
    });
    const client = new SessionClient({ sessionId: "s", engine: "postgres", server: "x", database: "app", readOnly: true }, "p", () => {});
    const v = render(<QueryDoc client={client} active sql="select * from t" onSqlChange={() => {}} />);
    const run = () => act(async () => fireEvent.click(v.getByRole("button", { name: /^Run\s*⌘↵$/ })));
    await run();
    expect(v.queryByRole("button", { name: /Compare/ })).toBeNull();
    fireEvent.click(v.getByRole("button", { name: "Pin" }));
    expect(v.getByRole("button", { name: "Pinned" })).toBeTruthy();
    await run();
    fireEvent.click(v.getByRole("button", { name: /Compare/ }));
    const status = v.getByRole("status").textContent;
    expect(status).toContain("1 changed");
    expect(status).toContain("1 added");
    expect(status).toContain("1 unchanged");
  });
});

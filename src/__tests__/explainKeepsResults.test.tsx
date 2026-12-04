// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));

import { QueryDoc } from "../pg/QueryDoc";
import { SessionClient } from "../session";

afterEach(cleanup);

it("explain adds a Plan tab and keeps the results it explains", async () => {
  invoke.mockImplementation(async (cmd: string, args?: { op?: { op: string; text?: string } }) => {
    if (cmd !== "session_call" || args?.op?.op !== "query") return [];
    const plan = args.op.text!.toUpperCase().startsWith("EXPLAIN");
    return plan
      ? { columns: ["QUERY PLAN"], rows: [["Seq Scan on t"]], rowCount: 1, truncated: false, affected: null, elapsedMs: 1 }
      : { columns: ["id"], rows: [["1"], ["2"]], rowCount: 2, truncated: false, affected: null, elapsedMs: 1 };
  });
  const client = new SessionClient({ sessionId: "s", engine: "postgres", server: "x", database: "app", readOnly: true }, "p", () => {});
  const v = render(<QueryDoc client={client} active sql="select id from t" onSqlChange={() => {}} />);
  await act(async () => fireEvent.click(v.getByRole("button", { name: /^Run\s*⌘↵$/ })));
  await act(async () => fireEvent.click(v.getByRole("button", { name: /^Explain/ })));
  // Plan tab is shown, and the Result tab is still there with its rows.
  expect(v.getByRole("button", { name: /^Plan/ }).className).toContain("on");
  fireEvent.click(v.getByRole("button", { name: /^Result/ }));
  expect(v.getByRole("button", { name: /^Result/ }).textContent).toContain("2");
  // Explaining again replaces the plan rather than piling up.
  await act(async () => fireEvent.click(v.getByRole("button", { name: /^Explain/ })));
  expect(v.getAllByRole("button", { name: /^Plan/ })).toHaveLength(1);
  // A normal run starts fresh.
  await act(async () => fireEvent.click(v.getByRole("button", { name: /^Run\s*⌘↵$/ })));
  expect(v.queryByRole("button", { name: /^Plan/ })).toBeNull();
});

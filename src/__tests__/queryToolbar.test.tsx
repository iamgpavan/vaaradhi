// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));

import { QueryDoc } from "../pg/QueryDoc";
import { SessionClient } from "../session";

afterEach(cleanup);
beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async (cmd: string, args?: { op?: { op: string } }) =>
    cmd === "session_call" && args?.op?.op === "query"
      ? { columns: ["QUERY PLAN"], rows: [["Seq Scan on t"]], rowCount: 1, truncated: false, affected: null, elapsedMs: 1 }
      : [],
  );
});

const doc = (readOnly: boolean) => {
  const client = new SessionClient({ sessionId: "s", engine: "postgres", server: "x", database: "app", readOnly }, "p", () => {});
  return render(<QueryDoc client={client} active sql="select 1" onSqlChange={() => {}} />);
};
const sent = () => invoke.mock.calls.filter(([c, a]) => c === "session_call" && a.op.op === "query").map(([, a]) => a.op.text);

it("explains without running, and offers real timings from the menu", async () => {
  const v = doc(true);
  await act(async () => fireEvent.click(v.getByRole("button", { name: "Explain" })));
  fireEvent.click(v.getByRole("button", { name: "More ways to explain" }));
  await act(async () => fireEvent.click(v.getByRole("menuitem", { name: "Run it and show real timings" })));
  expect(v.queryByRole("menu")).toBeNull();
  // The choice is for that run only.
  await act(async () => fireEvent.click(v.getByRole("button", { name: "Explain" })));
  expect(sent()).toEqual(["EXPLAIN select 1", "EXPLAIN (ANALYZE, BUFFERS) select 1", "EXPLAIN select 1"]);
});

it("says why real timings are unavailable on a writable connection", async () => {
  const v = doc(false);
  await act(async () => fireEvent.click(v.getByRole("button", { name: "More ways to explain" })));
  expect(v.getByRole("menuitem", { name: /need read-only/ })).toHaveProperty("disabled", true);
});

it("keeps names on the icon-only buttons", async () => {
  const v = doc(true);
  await act(async () => {});
  expect(v.getByRole("button", { name: "Save query" })).toBeTruthy();
  expect(v.getByRole("button", { name: "Format" })).toBeTruthy();
});

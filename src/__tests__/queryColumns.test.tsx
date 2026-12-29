// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, i) => ({ key: i, index: i, start: i * 28 })),
    getTotalSize: () => count * 28,
  }),
}));

import { QueryDoc } from "../pg/QueryDoc";
import { SessionClient } from "../session";

afterEach(() => (cleanup(), invoke.mockReset()));

const headers = (v: ReturnType<typeof render>) => [...v.container.querySelectorAll(".dg-th-name")].map((e) => e.textContent);

it("hides and reorders columns of a query result; the layout is kept in session memory", async () => {
  invoke.mockImplementation(async (cmd: string, args?: { op?: { op: string } }) => {
    if (cmd !== "session_call" || args?.op?.op !== "query") return [];
    return {
      columns: ["id", "name", "email"],
      rows: [
        ["1", "Ann", "ann@x.io"],
        ["2", "Bo", "bo@x.io"],
      ],
      rowCount: 2,
      truncated: false,
      affected: null,
      elapsedMs: 1,
    };
  });
  const client = new SessionClient({ sessionId: "s", engine: "postgres", server: "x", database: "app", readOnly: false }, "p", () => {});
  const mount = () => render(<QueryDoc client={client} active sql="select * from users" onSqlChange={() => {}} />);
  const v = mount();
  await act(async () => fireEvent.click(v.getByRole("button", { name: /^Run\s*⌘↵$/ })));
  expect(headers(v)).toEqual(["id", "name", "email"]);

  fireEvent.click(v.getByRole("button", { name: "Columns" }));
  fireEvent.click(v.getByRole("checkbox", { name: "name" }));
  expect(headers(v)).toEqual(["id", "email"]);
  fireEvent.click(v.getByRole("button", { name: "Move email left" }));
  fireEvent.click(v.getByRole("button", { name: "Move email left" }));
  expect(headers(v)).toEqual(["email", "id"]);

  // The header menu hides a column too, and the layout survives a remount (memory only).
  fireEvent.keyDown(document, { key: "Escape" });
  fireEvent.contextMenu(v.container.querySelectorAll(".dg-th")[1]);
  fireEvent.click(v.getByRole("menuitem", { name: "Hide column" }));
  expect(headers(v)).toEqual(["email"]);
  v.unmount();
  const again = mount();
  await act(async () => fireEvent.click(again.getByRole("button", { name: /^Run\s*⌘↵$/ })));
  expect(headers(again)).toEqual(["email"]);
});



it("preserves distinct cell values and real headers when query results have duplicate column names", async () => {
  invoke.mockImplementation(async (cmd: string, args?: { op?: { op: string } }) => {
    if (cmd !== "session_call" || args?.op?.op !== "query") return [];
    return {
      columns: ["id", "id"],
      rows: [
        ["left-1", "right-1"],
        ["left-2", "right-2"],
      ],
      rowCount: 2,
      truncated: false,
      affected: null,
      elapsedMs: 1,
    };
  });
  const client = new SessionClient({ sessionId: "s-dup", engine: "postgres", server: "x", database: "app", readOnly: false }, "p", () => {});
  const v = render(<QueryDoc client={client} active sql="select a.id, b.id from a join b on a.id = b.id" onSqlChange={() => {}} />);
  await act(async () => fireEvent.click(v.getByRole("button", { name: /^Run\s*⌘↵$/ })));
  expect(headers(v)).toEqual(["id", "id"]);
  expect(v.getByText("left-1")).toBeTruthy();
  expect(v.getByText("right-1")).toBeTruthy();
  expect(v.getByText("left-2")).toBeTruthy();
  expect(v.getByText("right-2")).toBeTruthy();

  fireEvent.click(v.getByRole("button", { name: "Columns" }));
  const checkboxes = v.getAllByRole("checkbox");
  expect(checkboxes).toHaveLength(2);
  fireEvent.click(checkboxes[1]);
  expect(v.queryByText("right-1")).toBeNull();
  expect(v.getByText("left-1")).toBeTruthy();
  expect(headers(v)).toEqual(["id"]);
});

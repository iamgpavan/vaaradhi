// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import { SqlConnection } from "../pg/SqlConnection";
import { SessionClient } from "../session";
import { Parking } from "../warm";
import type { SessionInfo } from "../api";

const info = (database: string): SessionInfo => ({ sessionId: `s-${database}`, engine: "postgres", server: "PostgreSQL 16", database, readOnly: false });
const opens = () => invoke.mock.calls.filter(([c]) => c === "open_session");
const closes = () => invoke.mock.calls.filter(([c]) => c === "close_session");

type Call = { sessionId: string; op: { op: string; path?: string[] } };

function backend(cmd: string, args?: { database?: string } & Partial<Call>) {
  if (cmd === "open_session") return Promise.resolve(info(args?.database ?? "?"));
  if (cmd !== "session_call") return Promise.resolve(undefined);
  const { op, sessionId } = args as Call;
  if (op.op === "query") return Promise.resolve({ columns: [], rows: [], rowCount: 0, truncated: false, affected: 0, elapsedMs: 1 });
  if (op.op === "tableRows") return Promise.resolve({ columns: [], rows: [], total: 0, estimated: false, elapsedMs: 1 });
  if (op.op === "tableStructure") return Promise.resolve({ columns: [], indexes: [], constraints: [], referencedBy: [] });
  if (op.op === "completions") return Promise.resolve([{ schema: "public", name: `${sessionId.slice(2)}_orders`, columns: [] }, { schema: "public", name: `${sessionId.slice(2)}_users`, columns: [] }]);
  if (op.op === "databases") return Promise.resolve([{ name: "app", current: true }, { name: "shop", current: false }]);
  if (op.op === "browse") {
    const db = sessionId.slice(2);
    if (!op.path!.length) return Promise.resolve([{ name: "public", kind: "schema", leaf: false }]);
    if (op.path!.length === 1) return Promise.resolve([{ name: `${db}_orders`, kind: "table", leaf: false, rows: 1234567 }, { name: `${db}_users`, kind: "table", leaf: false }]);
  }
  return Promise.resolve([]);
}

const mount = () => {
  const app = new SessionClient(info("app"), "p1", () => {});
  return render(<SqlConnection profileId="p1" initial={app} visible makeClient={(i) => new SessionClient(i, "p1", () => {})} onSummary={() => {}} parking={new Parking()} />);
};

const row = (v: ReturnType<typeof render>, name: string) => v.getByText(name, { selector: ".tree-name" }).closest("button")!;

describe("multi-database sidebar", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    invoke.mockImplementation(backend);
    localStorage.clear();
  });

  it("lists every database at the root; only the first is expanded and connected", async () => {
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = mount();
    });
    expect(row(v, "app").getAttribute("aria-expanded")).toBe("true");
    expect(row(v, "shop").getAttribute("aria-expanded")).toBe("false");
    expect(opens()).toHaveLength(0);
  });

  it("expanding a database opens exactly one session; tables open on that database; collapsing releases it", async () => {
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = mount();
    });
    await act(async () => {
      fireEvent.click(row(v, "shop"));
    });
    expect(opens()).toEqual([["open_session", { id: "p1", database: "shop" }]]);
    await act(async () => {
      fireEvent.click(v.getAllByText("public", { selector: ".tree-name" })[1].closest("button")!);
    });
    await act(async () => {
      fireEvent.click(row(v, "shop_orders"));
    });
    const tab = v.getAllByRole("tab").find((t) => t.textContent?.includes("shop_orders"));
    expect(tab?.textContent).toContain("shop");
    expect(JSON.parse(localStorage.getItem("vaaradhi.expanded.v1")!).p1).toContain("shop");

    // Still used by the table tab: collapsing keeps the session.
    await act(async () => {
      fireEvent.click(row(v, "shop"));
    });
    expect(closes()).toHaveLength(0);
    await act(async () => {
      fireEvent.click(tab!.querySelector(".tab-close")!);
    });
    expect(closes()).toEqual([["close_session", { sessionId: "s-shop" }]]);
  });

  it("filters tables under every expanded database", async () => {
    localStorage.setItem("vaaradhi.expanded.v1", JSON.stringify({ p1: ["app", "shop", "app\u0000public", "shop\u0000public"] }));
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = mount();
    });
    // Only database names are remembered, not deeper paths.
    expect(v.queryByText("app_users", { selector: ".tree-name" })).toBeNull();
    for (const name of ["app", "shop"]) {
      const schema = v.getAllByText("public", { selector: ".tree-name" })[name === "app" ? 0 : 1].closest("button")!;
      await act(async () => {
        fireEvent.click(schema);
      });
    }
    await act(async () => {
      fireEvent.change(v.getByPlaceholderText("Filter tables"), { target: { value: "orders" } });
    });
    const names = [...v.container.querySelectorAll(".tree-name")].map((n) => n.textContent);
    expect(names).toEqual(["app", "public", "app_orders", "shop", "public", "shop_orders"]);
  });

  it("right-click on a table starts a query on its database", async () => {
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = mount();
    });
    await act(async () => {
      fireEvent.click(row(v, "public"));
    });
    await act(async () => {
      fireEvent.contextMenu(row(v, "app_users"));
    });
    await act(async () => {
      fireEvent.click(v.getByRole("menuitem", { name: /New query/ }));
    });
    expect(v.container.querySelector(".query-bar .run-on-btn")?.textContent).toContain("app");
  });

  it("moves between rows with the arrow keys and jumps by typing", async () => {
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = mount();
    });
    const tree = v.container.querySelector(".tree")!;
    row(v, "app").focus();
    fireEvent.keyDown(tree, { key: "ArrowDown" });
    expect(document.activeElement).toBe(row(v, "public"));
    fireEvent.keyDown(tree, { key: "End" });
    expect(document.activeElement).toBe(row(v, "shop"));
    fireEvent.keyDown(tree, { key: "a" });
    expect(document.activeElement).toBe(row(v, "app"));
  });

  it("reloads the database's tree after a DDL statement and via Refresh", async () => {
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = mount();
    });
    const browses = () => invoke.mock.calls.filter(([c, a]) => c === "session_call" && a.op.op === "browse" && a.op.path.length === 0).length;
    await act(async () => {
      fireEvent.mouseDown(v.getAllByRole("tab").find((t) => t.textContent?.includes("Query 1"))!, { button: 0 });
    });
    // Counted after the query tab mounts (its schema picker lists schemas once).
    const before = browses();
    const editor = v.container.querySelector<HTMLTextAreaElement>(".tab-body:not([hidden]) textarea")!;
    await act(async () => {
      fireEvent.change(editor, { target: { value: "create table t (id int)" } });
    });
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: /Run all/ }));
    });
    expect(browses()).toBe(before + 1);
    await act(async () => {
      fireEvent.contextMenu(row(v, "app"));
    });
    await act(async () => {
      fireEvent.click(v.getByRole("menuitem", { name: "Refresh" }));
    });
    expect(browses()).toBe(before + 2);
  });

  it("⌘P opens any table in the connected databases", async () => {
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = mount();
    });
    await act(async () => {
      fireEvent.keyDown(window, { key: "p", metaKey: true });
    });
    const input = v.getByPlaceholderText("Open table…");
    await act(async () => {
      fireEvent.change(input, { target: { value: "usr" } });
    });
    expect(v.getAllByRole("button").filter((b) => b.classList.contains("palette-item")).map((b) => b.textContent)).toEqual(["app_users public"]);
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(v.getAllByRole("tab").some((t) => t.textContent?.includes("app_users"))).toBe(true);
  });

  it("hover action on a table starts a SELECT query on its database", async () => {
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = mount();
    });
    await act(async () => {
      fireEvent.click(row(v, "public"));
    });
    await act(async () => {
      fireEvent.click(row(v, "app_users").querySelector('[aria-label="New query (SELECT …)"]')!);
    });
    expect(v.container.querySelector<HTMLTextAreaElement>(".tab-body:not([hidden]) textarea")?.value).toBe('SELECT * FROM "public"."app_users" LIMIT 100;');
    // The action does not also open the table.
    expect(v.getAllByRole("tab").some((t) => t.textContent?.startsWith("app_users"))).toBe(false);
  });

  it("shows the row estimate next to a table", async () => {
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = mount();
    });
    await act(async () => {
      fireEvent.click(row(v, "public"));
    });
    expect(row(v, "app_orders").querySelector(".tree-count")?.textContent).toBe("1.2M");
    expect(row(v, "app_users").querySelector(".tree-count")).toBeNull();
  });

  it("pins a database to the top and remembers it; only problems get a dot", async () => {
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = mount();
    });
    const roots = () => [...v.container.querySelectorAll(".tree-item.kind-database .tree-name")].map((n) => n.textContent);
    expect(roots()).toEqual(["app", "shop"]);
    // Not opened yet: muted, and no status dot anywhere while connections are fine.
    expect(row(v, "shop").classList.contains("dim")).toBe(true);
    expect(row(v, "app").classList.contains("dim")).toBe(false);
    expect(v.container.querySelector(".tree-conn")).toBeNull();
    await act(async () => {
      fireEvent.click(row(v, "shop").querySelector('[aria-label="Pin to top"]')!);
    });
    expect(roots()).toEqual(["shop", "app"]);
    expect(row(v, "shop").querySelector(".tree-pin")).toBeTruthy();
    expect(JSON.parse(localStorage.getItem("vaaradhi.pinned.v1")!).p1).toEqual(["shop"]);
    cleanup();
    await act(async () => {
      v = mount();
    });
    expect(roots()).toEqual(["shop", "app"]);
  });
});

describe("closing every tab", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    invoke.mockImplementation(backend);
    localStorage.clear();
  });

  it("shows the empty state instead of crashing", async () => {
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = mount();
    });
    for (let n = v.getAllByRole("button", { name: "Close tab" }).length; n > 0; n--) {
      await act(async () => fireEvent.click(v.getAllByRole("button", { name: "Close tab" })[0]));
    }
    expect(v.queryAllByRole("button", { name: "Close tab" })).toHaveLength(0);
    expect(v.container.querySelector(".error-boundary, [role=alert]")).toBeNull();
    expect(v.container.querySelector(".result-empty")).toBeTruthy();
  });
});

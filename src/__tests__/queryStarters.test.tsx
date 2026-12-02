// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import { QueryDoc } from "../pg/QueryDoc";
import { SessionClient } from "../session";

const entry = (id: string, sql: string, ok = true) => ({ id, profileId: "p1", database: "app", sql, at: Date.now(), elapsedMs: 1, ok, rows: 1, error: null, ephemeral: false });

describe("empty query tab", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "history_list") return [entry("1", "select 1"), entry("2", "select 1"), entry("3", "select broken", false), entry("4", "select 2")];
      if (cmd === "saved_list") return [{ id: "s", profileId: "p1", name: "Active users", sql: "select * from users" }];
      return [];
    });
  });

  it("offers recent (deduped, successful only) and saved queries; clicking loads one", async () => {
    const onSqlChange = vi.fn();
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = render(<QueryDoc client={new SessionClient({ sessionId: "s1", engine: "postgres", server: "PG", database: "app", readOnly: true }, "p1", () => {})} active sql="" onSqlChange={onSqlChange} />);
    });
    const recent = [...v.container.querySelectorAll(".starter code")].map((c) => c.textContent);
    expect(recent).toEqual(["select 1", "select 2", "select * from users"]);
    fireEvent.click(v.getByText("Active users"));
    expect(onSqlChange).toHaveBeenCalledWith("select * from users");
  });

  it("hides them once the tab has text", async () => {
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = render(<QueryDoc client={new SessionClient({ sessionId: "s1", engine: "postgres", server: "PG", database: "app", readOnly: true }, "p1", () => {})} active sql="select 3" onSqlChange={() => {}} />);
    });
    expect(v.container.querySelector(".starters")).toBeNull();
  });
});

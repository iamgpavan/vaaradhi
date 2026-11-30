// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import { TAB_COLORS, autoColor, loadColors, resolveColor, saveColor, tableColorKey } from "../tabColors";
import { SqlConnection } from "../pg/SqlConnection";
import { SessionClient } from "../session";
import { Parking } from "../warm";
import type { SessionInfo } from "../api";

beforeEach(() => {
  cleanup();
  localStorage.clear();
  invoke.mockReset();
  invoke.mockImplementation(async (cmd: string) => (cmd === "session_call" ? [] : undefined));
});

describe("autoColor", () => {
  it("is stable and stays in the palette", () => {
    // Pinned values: changing the hash would recolor everyone's tabs.
    expect(autoColor("postgres")).toBe("lime");
    expect(autoColor("app")).toBe("pink");
    expect(autoColor("")).toBe(TAB_COLORS[0x811c9dc5 % TAB_COLORS.length]);
    for (const db of ["app", "orders", "analytics", "postgres", "x".repeat(300)]) expect(TAB_COLORS).toContain(autoColor(db));
  });
  it("spreads different names over several colors", () => {
    const used = new Set(Array.from({ length: 40 }, (_, i) => autoColor(`db${i}`)));
    expect(used.size).toBeGreaterThanOrEqual(5);
  });
  it("never uses red or amber (reserved for prod/read-only/trouble)", () => {
    for (const c of TAB_COLORS) expect(["red", "amber", "orange", "yellow"]).not.toContain(c);
  });
});

describe("overrides", () => {
  it("a hand pick wins over auto; 'none' hides auto", () => {
    expect(resolveColor(undefined, "blue")).toBe("blue");
    expect(resolveColor("pink", "blue")).toBe("pink");
    expect(resolveColor("none", "blue")).toBeUndefined();
    expect(resolveColor(undefined, undefined)).toBeUndefined();
  });
  it("persists per profile and table, and can be cleared", () => {
    const k = tableColorKey("app", "public", "users");
    saveColor("p1", k, "teal");
    expect(loadColors("p1")[k]).toBe("teal");
    expect(loadColors("p2")[k]).toBeUndefined();
    saveColor("p1", k, undefined);
    expect(loadColors("p1")[k]).toBeUndefined();
  });
  it("ignores junk in storage", () => {
    localStorage.setItem("vaaradhi.tabColors.v1", JSON.stringify({ p1: { a: "red", b: "teal" } }));
    expect(loadColors("p1")).toEqual({ b: "teal" });
  });
});

describe("tab color menu", () => {
  it("right-click a tab, pick a color, the tab shows it", async () => {
    const info: SessionInfo = { sessionId: "s1", engine: "postgres", server: "PostgreSQL 16", database: "app", readOnly: true };
    const client = new SessionClient(info, "p1", () => {});
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<SqlConnection profileId="p1" initial={client} visible makeClient={(i) => new SessionClient(i, "p1", () => {})} onSummary={() => {}} parking={new Parking()} />);
    });
    const tab = [...view.container.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent?.includes("Query 1"))!;
    // One database open: no auto color.
    expect(tab.dataset.color).toBeUndefined();
    fireEvent.contextMenu(tab, { clientX: 10, clientY: 10 });
    fireEvent.click(view.getByRole("menuitemradio", { name: "pink" }));
    expect(tab.dataset.color).toBe("pink");
    expect(view.queryByRole("menu")).toBeNull();
  });
});

// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import { Home } from "../Home";
import { Tree } from "../Tree";
import type { Profile } from "../types";

const profile = (id: string, name: string): Profile => ({ id, name, engine: "postgres", environment: "dev", host: "db.local", port: 5432, tls: "require", readOnly: false });

const noop = () => {};

describe("double-click to connect", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    localStorage.clear();
  });

  it("connects an unconnected profile exactly once, even under StrictMode", async () => {
    const info = { sessionId: "s1", engine: "postgres", server: "PostgreSQL 16", database: "app", readOnly: false };
    invoke.mockImplementation(async (cmd: string) => (cmd === "open_session" ? info : undefined));
    const onConnected = vi.fn();
    const p = profile("p1", "Orders");
    const r = render(
      <StrictMode>
        <Home profiles={[p]} connected={new Set()} onConnected={onConnected} onOpen={noop} onEdit={noop} onNew={noop} onToggleFavorite={noop} onTogglePin={noop} onDisconnect={noop} />
      </StrictMode>,
    );
    const row = r.getByText("Orders").closest(".home-row")!;
    await act(async () => {
      fireEvent.click(row);
      fireEvent.doubleClick(row);
    });
    expect(invoke.mock.calls.filter(([c]) => c === "open_session")).toEqual([["open_session", { id: "p1", database: undefined }]]);
    expect(onConnected).toHaveBeenCalledWith(p, info);
  });

  it("repeated Enter while connecting opens only one session", async () => {
    let resolve!: (v: unknown) => void;
    const info = { sessionId: "s1", engine: "postgres", server: "PostgreSQL 16", database: "app", readOnly: false };
    invoke.mockImplementation((cmd: string) => (cmd === "open_session" ? new Promise((r) => (resolve = r)) : Promise.resolve(undefined)));
    const onConnected = vi.fn();
    const p = profile("p1", "Orders");
    const r = render(<Home profiles={[p]} connected={new Set()} onConnected={onConnected} onOpen={noop} onEdit={noop} onNew={noop} onToggleFavorite={noop} onTogglePin={noop} onDisconnect={noop} />);
    const row = r.getByText("Orders").closest(".home-row")!;
    await act(async () => {
      fireEvent.keyDown(row, { key: "Enter" });
    });
    await act(async () => {
      fireEvent.keyDown(row, { key: "Enter" });
      fireEvent.doubleClick(row);
    });
    await act(async () => resolve(info));
    expect(invoke.mock.calls.filter(([c]) => c === "open_session")).toHaveLength(1);
    expect(onConnected).toHaveBeenCalledTimes(1);
  });

  it("keys and double-clicks on the favorite star do not connect", () => {
    const onToggleFavorite = vi.fn();
    const onOpen = vi.fn();
    const p = profile("p1", "Orders");
    const r = render(<Home profiles={[p]} connected={new Set(["p1"])} onConnected={noop} onOpen={onOpen} onEdit={noop} onNew={noop} onToggleFavorite={onToggleFavorite} onTogglePin={noop} onDisconnect={noop} />);
    const star = r.getByTitle("Add to favorites");
    fireEvent.keyDown(star, { key: "Enter" });
    fireEvent.keyDown(star, { key: " " });
    fireEvent.doubleClick(star);
    expect(onOpen).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith("open_session", expect.anything());
  });

  it("opens a connected profile on double-click and Enter", () => {
    const onOpen = vi.fn();
    const p = profile("p1", "Orders");
    const r = render(<Home profiles={[p]} connected={new Set(["p1"])} onConnected={noop} onOpen={onOpen} onEdit={noop} onNew={noop} onToggleFavorite={noop} onTogglePin={noop} onDisconnect={noop} />);
    const row = r.getByText("Orders").closest(".home-row")!;
    fireEvent.doubleClick(row);
    fireEvent.keyDown(row, { key: "Enter" });
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(invoke).not.toHaveBeenCalledWith("open_session", expect.anything());
  });

  it("a double-click in the tree opens once and leaves the node expanded", async () => {
    const onOpen = vi.fn();
    const load = vi.fn(async (path: string[]) =>
      path.length === 0 ? [{ name: "public", kind: "schema", leaf: false }] : [{ name: "users", kind: "table", leaf: false }],
    );
    const r = render(<Tree load={load} onOpen={onOpen} />);
    const schema = await r.findByText("public");
    const btn = schema.closest("button")!;
    fireEvent.click(btn, { detail: 1 });
    fireEvent.click(btn, { detail: 2 });
    fireEvent.doubleClick(btn);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(await r.findByText("users")).toBeTruthy();
  });

  it("a click on a table opens it without expanding; the chevron and Arrow Right expand", async () => {
    const onOpen = vi.fn();
    const load = vi.fn(async (path: string[]) =>
      path.length === 0
        ? [{ name: "users", kind: "table", leaf: false }]
        : [{ name: "id", kind: "column", leaf: true, detail: "integer" }],
    );
    const r = render(<Tree load={load} onOpen={onOpen} />);
    const btn = (await r.findByText("users")).closest("button")!;
    fireEvent.click(btn, { detail: 1 });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(btn.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(btn.querySelector(".chev-hit")!, { detail: 1 });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(await r.findByText("id")).toBeTruthy();

    fireEvent.keyDown(btn, { key: "ArrowLeft" });
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.keyDown(btn, { key: "ArrowRight" });
    expect(btn.getAttribute("aria-expanded")).toBe("true");
  });
});

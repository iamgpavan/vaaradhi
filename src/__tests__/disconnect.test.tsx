// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { Home } from "../Home";
import { Rail } from "../Rail";
import type { Profile } from "../types";

const profile = (id: string, name: string): Profile => ({ id, name, engine: "mongo", environment: "dev", host: "db.local", port: 27017, tls: "require", readOnly: false });
const noop = () => {};

describe("disconnect outside the connection view", () => {
  beforeEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("right-clicking a rail tile offers Disconnect", () => {
    const onDisconnect = vi.fn();
    const onSelect = vi.fn();
    const r = render(
      <Rail items={[{ profile: profile("p1", "UAT Mongo"), tabs: 1, status: "ok", pinned: false }]} onTogglePin={noop} active="home" onHome={noop} onSelect={onSelect} onNew={noop} onDisconnect={onDisconnect} />,
    );
    fireEvent.contextMenu(r.getByTitle(/UAT Mongo/));
    fireEvent.click(r.getByRole("menuitem", { name: /Disconnect/ }));
    expect(onDisconnect).toHaveBeenCalledWith("p1");
    expect(onSelect).not.toHaveBeenCalled();
    expect(r.queryByRole("menu")).toBeNull();
  });

  it("Escape closes the rail menu without disconnecting", () => {
    const onDisconnect = vi.fn();
    const r = render(
      <Rail items={[{ profile: profile("p1", "UAT Mongo"), tabs: 1, status: "ok", pinned: false }]} onTogglePin={noop} active="home" onHome={noop} onSelect={noop} onNew={noop} onDisconnect={onDisconnect} />,
    );
    fireEvent.contextMenu(r.getByTitle(/UAT Mongo/));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(r.queryByRole("menu")).toBeNull();
    expect(onDisconnect).not.toHaveBeenCalled();
  });

  it("connected Home rows have a Disconnect button that doesn't open the connection", () => {
    const onDisconnect = vi.fn();
    const onOpen = vi.fn();
    const live = profile("p1", "UAT Mongo");
    const r = render(
      <Home profiles={[live, profile("p2", "Idle")]} connected={new Set(["p1"])} onConnected={noop} onOpen={onOpen} onEdit={noop} onNew={noop} onToggleFavorite={noop} onTogglePin={noop} onDisconnect={onDisconnect} />,
    );
    expect(r.queryByLabelText("Disconnect Idle")).toBeNull();
    const btn = r.getByLabelText("Disconnect UAT Mongo");
    fireEvent.click(btn);
    fireEvent.doubleClick(btn);
    expect(onDisconnect).toHaveBeenCalledWith(live);
    expect(onOpen).not.toHaveBeenCalled();
  });
});

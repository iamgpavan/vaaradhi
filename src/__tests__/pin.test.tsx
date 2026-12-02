// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { Home } from "../Home";
import { Rail } from "../Rail";
import type { Profile } from "../types";

const profile = (id: string, name: string, pinned = false): Profile => ({ id, name, engine: "mongo", environment: "dev", host: "db.local", port: 27017, tls: "require", readOnly: false, pinned });
const noop = () => {};

describe("pinned connections", () => {
  beforeEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("show in the rail while not connected, and clicking one asks to open it", () => {
    const onSelect = vi.fn();
    const onTogglePin = vi.fn();
    const r = render(
      <Rail items={[{ profile: profile("p1", "UAT Mongo", true), tabs: 0, pinned: true }]} active="home" onHome={noop} onSelect={onSelect} onNew={noop} onDisconnect={noop} onTogglePin={onTogglePin} />,
    );
    const tile = r.getByTitle(/UAT Mongo \(click to connect\)/);
    expect(tile.className).toContain("idle");
    fireEvent.click(tile);
    expect(onSelect).toHaveBeenCalledWith("p1");

    // Not open: the menu offers Unpin, not Disconnect.
    fireEvent.contextMenu(tile);
    expect(r.queryByRole("menuitem", { name: /Disconnect/ })).toBeNull();
    fireEvent.click(r.getByRole("menuitem", { name: /Unpin from rail/ }));
    expect(onTogglePin).toHaveBeenCalledWith("p1");
  });

  it("can be pinned from a Home row without connecting", () => {
    const onTogglePin = vi.fn();
    const onConnected = vi.fn();
    const p = profile("p1", "Orders");
    const r = render(<Home profiles={[p]} connected={new Set()} onConnected={onConnected} onOpen={noop} onEdit={noop} onNew={noop} onToggleFavorite={noop} onTogglePin={onTogglePin} onDisconnect={noop} />);
    const pin = r.getByRole("button", { name: "Pin Orders" });
    fireEvent.doubleClick(pin);
    fireEvent.click(pin);
    expect(onTogglePin).toHaveBeenCalledWith(p);
    expect(onConnected).not.toHaveBeenCalled();
  });

  it("a rail request for an open connection opens it", () => {
    const onOpen = vi.fn();
    const handled = vi.fn();
    const p = profile("p1", "Orders", true);
    render(
      <Home profiles={[p]} connected={new Set(["p1"])} onConnected={noop} onOpen={onOpen} onEdit={noop} onNew={noop} onToggleFavorite={noop} onTogglePin={noop} onDisconnect={noop} connectRequest="p1" onConnectRequestHandled={handled} />,
    );
    expect(onOpen).toHaveBeenCalledWith(p);
    expect(handled).toHaveBeenCalled();
  });
});

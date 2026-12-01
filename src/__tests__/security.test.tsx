// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import { ConnectionSheet } from "../ConnectionSheet";
import { SessionClient } from "../session";
import { WriteLock } from "../ui";
import type { SessionInfo } from "../api";

const ro: SessionInfo = { sessionId: "ro", engine: "postgres", server: "PostgreSQL 17", database: "app", readOnly: true, prod: true };

describe("production write unlock", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
  });

  it("is offered only on production sessions", () => {
    render(<WriteLock client={new SessionClient({ ...ro, prod: false }, "p1", () => {})} />);
    expect(screen.getByText("Read-only")).toBeTruthy();
    expect(screen.queryByText(/Unlock writes/)).toBeNull();
  });

  it("swaps to the writable session and shows the time left", async () => {
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "unlock_writes" ? { ...ro, sessionId: "rw", readOnly: false, writeMsLeft: 15 * 60 * 1000 } : undefined,
    );
    const client = new SessionClient(ro, "p1", () => {});
    const view = render(<WriteLock client={client} />);
    await act(async () => {
      fireEvent.click(screen.getByText(/Unlock writes/));
    });
    expect(invoke).toHaveBeenCalledWith("unlock_writes", { sessionId: "ro", database: "app" });
    expect(client.info.sessionId).toBe("rw");
    expect(client.readOnly).toBe(false);
    view.rerender(<WriteLock client={client} />);
    expect(screen.getByText(/Writes unlocked · 1[45]:\d\d/)).toBeTruthy();
  });

  it("stays read-only and shows why when Touch ID is cancelled", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "unlock_writes") throw { code: "invalid", message: "authentication was cancelled or failed" };
    });
    const client = new SessionClient(ro, "p1", () => {});
    render(<WriteLock client={client} />);
    await act(async () => {
      fireEvent.click(screen.getByText(/Unlock writes/));
    });
    expect(client.readOnly).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("cancelled");
  });
});

describe("connection form TLS", () => {
  beforeEach(() => cleanup());

  const sheet = () => render(<ConnectionSheet onClose={() => {}} onSaved={() => {}} onDeleted={() => {}} />);

  it("defaults new profiles to verify-full with no warning", () => {
    sheet();
    const tls = screen.getByDisplayValue("Verify certificate and hostname") as HTMLSelectElement;
    expect(tls.value).toBe("verify-full");
    expect(screen.queryByText(/pose as this server/)).toBeNull();
  });

  it("warns that require lets an impostor capture the password", () => {
    sheet();
    fireEvent.change(screen.getByDisplayValue("Verify certificate and hostname"), { target: { value: "require" } });
    expect(screen.getByText(/pose as this server and capture the password/)).toBeTruthy();
  });

  it("pasting a mongodb+srv URI turns TLS back on and moves credentials out", () => {
    sheet();
    fireEvent.click(screen.getByText("MongoDB"));
    fireEvent.change(screen.getByDisplayValue("Verify certificate and hostname"), { target: { value: "disable" } });
    fireEvent.change(screen.getByPlaceholderText(/mongodb\+srv/), { target: { value: "mongodb+srv://svc:pw@dev.example.net/?retryWrites=true" } });
    expect((screen.getByDisplayValue("Verify certificate and hostname") as HTMLSelectElement).value).toBe("verify-full");
    expect(screen.getByDisplayValue("mongodb+srv://dev.example.net/?retryWrites=true")).toBeTruthy();
    expect(screen.getByDisplayValue("svc")).toBeTruthy();
  });

  it("warns when a mongodb+srv profile has TLS off", () => {
    sheet();
    fireEvent.click(screen.getByText("MongoDB"));
    fireEvent.change(screen.getByPlaceholderText(/mongodb\+srv/), { target: { value: "mongodb+srv://dev.example.net" } });
    fireEvent.change(screen.getByDisplayValue("Verify certificate and hostname"), { target: { value: "disable" } });
    expect(screen.getByText(/require TLS and reset connections/)).toBeTruthy();
  });
});

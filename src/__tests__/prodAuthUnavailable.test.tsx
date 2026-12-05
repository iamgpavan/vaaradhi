// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import type { Profile } from "../types";

const profile = (environment: Profile["environment"]): Profile => ({ id: "p1", name: "Orders", engine: "postgres", environment, host: "db.local", port: 5432, tls: "require", readOnly: false });

/** Fresh modules per test: the availability check is cached for the app's lifetime. */
async function renderDetail(p: Profile) {
  vi.resetModules();
  const { Detail } = await import("../Detail");
  let r!: ReturnType<typeof render>;
  await act(async () => {
    r = render(<Detail profile={p} onEdit={() => {}} onConnected={() => {}} />);
  });
  return { r, connect: r.getByRole("button", { name: /Connect/ }) as HTMLButtonElement };
}

describe("production without an owner check", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
  });

  it("disables Connect and says why", async () => {
    invoke.mockImplementation(async (cmd: string) => (cmd === "platform_info" ? { os: "linux", authAvailable: false } : undefined));
    const { r, connect } = await renderDetail(profile("prod"));
    expect(connect.disabled).toBe(true);
    expect(r.getByText(/Production connections need .* not available on this system/)).toBeTruthy();
  });

  it("allows Connect when the check is available", async () => {
    invoke.mockImplementation(async (cmd: string) => (cmd === "platform_info" ? { os: "windows", authAvailable: true } : undefined));
    const { r, connect } = await renderDetail(profile("prod"));
    expect(connect.disabled).toBe(false);
    expect(r.queryByText(/not available on this system/)).toBeNull();
  });

  it("leaves Connect on when the check itself fails (the backend still refuses)", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "platform_info") throw { code: "unknown", message: "boom" };
    });
    const { connect } = await renderDetail(profile("prod"));
    expect(connect.disabled).toBe(false);
  });

  it("never asks for non-production profiles", async () => {
    const { connect } = await renderDetail(profile("dev"));
    expect(connect.disabled).toBe(false);
    expect(invoke.mock.calls.some(([c]) => c === "platform_info")).toBe(false);
  });
});

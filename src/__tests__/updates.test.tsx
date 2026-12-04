// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));

import { UpdateBanner } from "../UpdateBanner";
import { About } from "../About";
import { dueForCheck, loadUpdatePrefs, saveUpdatePrefs } from "../updates";

const release = { version: "0.1.0-beta.7", url: "https://github.com/iamgpavan/vaaradhi-releases/releases/tag/v0.1.0-beta.7", upgradeCommand: "brew upgrade --cask vaaradhi" };
const calls = (cmd: string) => invoke.mock.calls.filter((c) => c[0] === cmd).length;

beforeEach(() => {
  cleanup();
  localStorage.clear();
  invoke.mockReset();
  invoke.mockImplementation(async (cmd: string) => (cmd === "check_update" ? { current: "0.1.0-beta.6", available: release } : cmd === "app_version" ? "0.1.0-beta.6" : undefined));
});

describe("update checks", () => {
  it("asks once and makes no network call until the user says yes", async () => {
    const v = render(<UpdateBanner />);
    expect(v.getByRole("region", { name: "Update checks" })).toBeTruthy();
    expect(calls("check_update")).toBe(0);
    await act(async () => fireEvent.click(v.getByRole("button", { name: "No" })));
    expect(loadUpdatePrefs().enabled).toBe(false);
    expect(calls("check_update")).toBe(0);
    cleanup();
    // Next launch: not asked again, still no call.
    const again = render(<UpdateBanner />);
    await act(async () => {});
    expect(again.queryByRole("region")).toBeNull();
    expect(calls("check_update")).toBe(0);
  });

  it("after yes, checks and shows a newer release; Later hides that version", async () => {
    const v = render(<UpdateBanner />);
    await act(async () => fireEvent.click(v.getByRole("button", { name: "Yes, check" })));
    await vi.waitFor(() => expect(v.getByRole("region", { name: "Update available" }).textContent).toContain("0.1.0-beta.7"));
    expect(v.getByText("brew upgrade --cask vaaradhi")).toBeTruthy();
    fireEvent.click(v.getByRole("button", { name: "Release notes" }));
    expect(invoke).toHaveBeenCalledWith("open_release", { url: release.url });
    fireEvent.click(v.getByRole("button", { name: "Later" }));
    expect(v.queryByRole("region")).toBeNull();
    expect(loadUpdatePrefs().dismissed).toBe("0.1.0-beta.7");
    // Checked today: the next launch doesn't call again.
    cleanup();
    render(<UpdateBanner />);
    await act(async () => {});
    expect(calls("check_update")).toBe(1);
  });

  it("checks at most once a day, only when turned on", () => {
    const now = 10 * 86_400_000;
    expect(dueForCheck({ enabled: null, lastCheck: 0, dismissed: null }, now)).toBe(false);
    expect(dueForCheck({ enabled: false, lastCheck: 0, dismissed: null }, now)).toBe(false);
    expect(dueForCheck({ enabled: true, lastCheck: now - 1000, dismissed: null }, now)).toBe(false);
    expect(dueForCheck({ enabled: true, lastCheck: now - 86_400_000, dismissed: null }, now)).toBe(true);
  });

  it("About shows the version, changes the choice, and checks on demand", async () => {
    saveUpdatePrefs({ enabled: false, lastCheck: 0, dismissed: null });
    const v = render(<About onClose={() => {}} />);
    await vi.waitFor(() => expect(v.getByRole("heading").textContent).toBe("Vaaradhi 0.1.0-beta.6"));
    fireEvent.click(v.getByRole("checkbox"));
    expect(loadUpdatePrefs().enabled).toBe(true);
    await act(async () => fireEvent.click(v.getByRole("button", { name: /Check now/ })));
    expect(v.getByRole("status").textContent).toContain("0.1.0-beta.7 is available");
  });
});

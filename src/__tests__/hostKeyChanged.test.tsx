// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { invoke } from "@tauri-apps/api/core";
import { TestStatus } from "../TestStatus";

afterEach(() => {
  cleanup();
  vi.mocked(invoke).mockReset();
});

const changed = {
  kind: "error" as const,
  error: {
    code: "host_key_changed",
    message: "SSH host key has CHANGED.",
    host: "db.example",
    port: 2222,
    fingerprint: "SHA256:new",
    oldFingerprint: "SHA256:old",
    source: "ssh" as const,
  },
};

describe("changed SSH host key", () => {
  it("shows both fingerprints and requires confirmation before replacing", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    const onRetry = vi.fn();
    const r = render(<TestStatus state={changed} onRetry={onRetry} />);

    expect(r.getByText("SHA256:old")).toBeTruthy();
    expect(r.getByText("SHA256:new")).toBeTruthy();
    expect(r.getByText(/saved in your ~\/\.ssh\/known_hosts/)).toBeTruthy();

    const button = r.getByRole("button", { name: /Replace key and connect/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(r.getByRole("checkbox"));
    expect(button.disabled).toBe(false);
    fireEvent.click(button);

    await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));
    expect(invoke).toHaveBeenCalledWith("trust_host_key", {
      host: "db.example",
      port: 2222,
      fingerprint: "SHA256:new",
    });
  });

  it("shows the error and does not retry when replacing fails", async () => {
    vi.mocked(invoke).mockRejectedValueOnce({ code: "invalid", message: "authentication cancelled" });
    const onRetry = vi.fn();
    const r = render(<TestStatus state={changed} onRetry={onRetry} />);
    fireEvent.click(r.getByRole("checkbox"));
    fireEvent.click(r.getByRole("button", { name: /Replace key and connect/ }));
    await waitFor(() => expect(r.getByText("authentication cancelled")).toBeTruthy());
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("clears the confirmation when a different key is shown", () => {
    const r = render(<TestStatus state={changed} onRetry={vi.fn()} />);
    fireEvent.click(r.getByRole("checkbox"));
    r.rerender(
      <TestStatus
        state={{ ...changed, error: { ...changed.error, fingerprint: "SHA256:other" } }}
        onRetry={vi.fn()}
      />,
    );
    expect((r.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    const button = r.getByRole("button", { name: /Replace key and connect/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
});

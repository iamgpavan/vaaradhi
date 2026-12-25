// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { ConnectionSheet } from "../ConnectionSheet";
import type { Profile } from "../types";

const saved: Profile = { id: "p1", name: "orders", engine: "postgres", environment: "dev", host: "db.internal", port: 5432, tls: "verify-full", readOnly: false };
const noop = () => {};
const LABEL = "CA certificate file";

describe("CA certificate file", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    invoke.mockResolvedValue(saved);
  });

  it("is saved with the profile and asks for the password again", async () => {
    const r = render(<ConnectionSheet initial={saved} onClose={noop} onSaved={noop} onDeleted={noop} />);
    expect(r.queryByPlaceholderText(/enter it again/)).toBeNull();
    fireEvent.change(r.getByLabelText(LABEL), { target: { value: "~/certs/ca.pem" } });
    expect(r.getByPlaceholderText(/enter it again/)).toBeTruthy();
    fireEvent.click(r.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(JSON.stringify(invoke.mock.calls)).toContain('"caFile":"~/certs/ca.pem"'));
  });

  it("is offered only when certificates are verified", () => {
    const r = render(<ConnectionSheet initial={{ ...saved, tls: "require" }} onClose={noop} onSaved={noop} onDeleted={noop} />);
    expect(r.queryByLabelText(LABEL)).toBeNull();
  });
});

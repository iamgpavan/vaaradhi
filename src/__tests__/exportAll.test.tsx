// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
const channels: { onmessage?: (e: unknown) => void }[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...a: unknown[]) => invoke(...a),
  Channel: class {
    onmessage?: (e: unknown) => void;
    constructor() {
      channels.push(this);
    }
  },
}));

import type { Engine } from "../types";
import { SessionClient } from "../session";
import { ExportAllButton, ExportStatus, exportFormats, useExport } from "../useExport";

const client = (engine: Engine = "postgres") =>
  new SessionClient({ sessionId: "s1", engine, server: "x", database: "app", readOnly: true }, "p1", () => {});
const calls = (cmd: string) => invoke.mock.calls.filter(([c]) => c === cmd);

function Probe({ c }: { c: SessionClient }) {
  const x = useExport(c);
  return (
    <>
      <ExportAllButton x={x} formats={exportFormats(c)} label="Export all" onExport={(f) => x.start({ op: "exportQuery", text: "select * from t" }, f, "q")} />
      <ExportStatus x={x} />
    </>
  );
}

describe("Export all", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    channels.length = 0;
  });

  it("offers formats by data model", () => {
    expect(exportFormats(client("postgres"))).toEqual(["csv", "json"]);
    expect(exportFormats(client("mongo"))).toEqual(["json"]);
    expect(exportFormats(client("redis"))).toEqual([]);
  });

  it("streams with progress, can be cancelled, and reports where it saved", async () => {
    let finish!: (v: unknown) => void;
    invoke.mockImplementation((cmd: string) =>
      cmd === "export_rows" ? new Promise((r) => (finish = r)) : Promise.resolve({ cancelled: true }),
    );
    const v = render(<Probe c={client()} />);
    fireEvent.click(v.getByRole("button", { name: /Export all/ }));
    fireEvent.click(v.getByRole("menuitem", { name: "CSV" }));
    const [, args] = calls("export_rows")[0];
    expect(args).toMatchObject({ sessionId: "s1", op: { op: "exportQuery", text: "select * from t" }, format: "csv", name: "q" });
    expect(v.getByRole("button", { name: /Export all/ })).toHaveProperty("disabled", true);

    act(() => channels[0].onmessage?.({ rows: 12345, bytes: 3 << 20, truncated: false }));
    expect(v.getByRole("status").textContent).toContain("12,345 rows · 3.0 MB");

    fireEvent.click(v.getByRole("button", { name: "Cancel" }));
    expect(calls("session_call").slice(-1)[0]?.[1]).toEqual({ sessionId: "s1", op: { op: "cancel" } });

    await act(async () => finish({ path: "/Users/me/Downloads/q.csv", rows: 20000, bytes: 1, truncated: false }));
    expect(v.getByRole("status").textContent).toContain("Saved 20,000 rows to /Users/me/Downloads/q.csv");
  });

  it("clears quietly when cancelled and shows errors", async () => {
    invoke.mockRejectedValueOnce({ code: "cancelled", message: "Cancelled" });
    const v = render(<Probe c={client()} />);
    fireEvent.click(v.getByRole("button", { name: /Export all/ }));
    await act(async () => fireEvent.click(v.getByRole("menuitem", { name: "JSON" })));
    expect(v.queryByRole("status")).toBeNull();

    invoke.mockRejectedValueOnce({ code: "invalid", message: "export runs exactly one statement" });
    fireEvent.click(v.getByRole("button", { name: /Export all/ }));
    await act(async () => fireEvent.click(v.getByRole("menuitem", { name: "JSON" })));
    expect(v.getByRole("status").textContent).toContain("exactly one statement");
  });

  it("reopens an expired session and starts again", async () => {
    invoke.mockImplementation((cmd: string) => {
      if (cmd === "export_rows" && calls("export_rows").length === 1) return Promise.reject({ code: "expired", message: "gone" });
      if (cmd === "open_session") return Promise.resolve({ sessionId: "s2", engine: "mongo", server: "x", database: null, readOnly: true });
      return Promise.resolve({ path: "/d/c.json", rows: 3, bytes: 9, truncated: true });
    });
    const v = render(<Probe c={client("mongo")} />);
    // One format: no menu, the button exports straight away.
    await act(async () => fireEvent.click(v.getByRole("button", { name: "Export all (JSON)" })));
    expect(calls("export_rows").map(([, a]) => (a as { sessionId: string }).sessionId)).toEqual(["s1", "s2"]);
    expect(v.getByRole("status").textContent).toContain("stopped at the export limit");
  });
});

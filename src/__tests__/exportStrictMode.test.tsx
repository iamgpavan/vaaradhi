// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));

import { ExportAllButton, ExportStatus, useExport } from "../useExport";
import { SessionClient } from "../session";

afterEach(cleanup);

function Harness({ client }: { client: SessionClient }) {
  const x = useExport(client);
  return (
    <>
      <ExportAllButton x={x} formats={["csv"]} label="Export all" onExport={(f) => x.start({ op: "exportQuery", text: "select 1" }, f, "q")} />
      <ExportStatus x={x} />
    </>
  );
}

it("shows the saved line under StrictMode (mount, unmount, remount in dev)", async () => {
  invoke.mockResolvedValue({ path: "/Users/me/Downloads/q.csv", rows: 3, bytes: 9, truncated: false });
  const client = new SessionClient({ sessionId: "s", engine: "postgres", server: "x", database: "app", readOnly: true }, "p", () => {});
  const v = render(
    <StrictMode>
      <Harness client={client} />
    </StrictMode>,
  );
  await act(async () => fireEvent.click(v.getByRole("button", { name: /Export all/ })));
  await vi.waitFor(() => expect(v.getByRole("status").textContent).toContain("Saved 3 rows to /Users/me/Downloads/q.csv"));
});

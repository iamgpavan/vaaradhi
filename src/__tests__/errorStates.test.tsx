// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OverviewDoc } from "../pg/OverviewDoc";
import { StructureView } from "../pg/StructureView";
import type { SessionClient } from "../session";

afterEach(() => cleanup());

const client = (call: (req: { op: string }) => Promise<unknown>) => ({ call: vi.fn(call), readOnly: true }) as unknown as SessionClient;

describe("error states", () => {
  it("a failed overview refresh keeps the last snapshot and says so", async () => {
    let fail = false;
    const v = render(
      <OverviewDoc
        client={client(async () => {
          if (fail) throw { code: "connection", message: "server went away" };
          return { sections: [{ title: "Server", facts: [["Version", "16.2"]] }] };
        })}
      />,
    );
    await waitFor(() => expect(v.getByText("16.2")).toBeTruthy());
    fail = true;
    await act(async () => fireEvent.click(v.getByRole("button", { name: /Refresh/ })));
    expect(v.getByText(/Refresh failed: server went away/)).toBeTruthy();
    expect(v.getByText("16.2")).toBeTruthy();
  });

  it("a failed structure load can be retried", async () => {
    let calls = 0;
    const v = render(
      <StructureView
        client={client(async () => {
          if (calls++ === 0) throw { code: "connection", message: "timeout" };
          return { columns: [{ name: "id", type: "int", nullable: false, default: null, primaryKey: true, comment: null }], indexes: [], constraints: [], referencedBy: [], kind: "table", estimatedRows: 1, sizeBytes: 0, comment: null, viewDefinition: null };
        })}
        schema="public"
        table="t"
      />,
    );
    await waitFor(() => expect(v.getByText("timeout")).toBeTruthy());
    await act(async () => fireEvent.click(v.getByRole("button", { name: /Retry/ })));
    await waitFor(() => expect(v.getByText("id")).toBeTruthy());
  });
});

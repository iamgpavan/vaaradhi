// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OverviewDoc, type Section } from "../pg/OverviewDoc";
import type { SessionClient } from "../session";

const active: Section = {
  title: "Active queries",
  columns: ["PID", "User", "Query"],
  rows: [["4242", "app", "select pg_sleep(60)"]],
  kill: { idColumn: 0, terminate: true },
};

function fake(readOnly: boolean, killed = true) {
  const call = vi.fn(async (op: { op: string }) => (op.op === "overview" ? { sections: [active] } : { killed }));
  return { client: { call, readOnly } as unknown as SessionClient, call };
}

const mount = async (c: SessionClient) => {
  const v = render(<OverviewDoc client={c} />);
  await act(async () => {});
  return v;
};

describe("overview: stop running queries", () => {
  afterEach(cleanup);

  it("has no stop buttons on read-only connections", async () => {
    const v = await mount(fake(true).client);
    expect(v.getByText("select pg_sleep(60)")).toBeTruthy();
    expect(v.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(v.queryByRole("button", { name: "Terminate" })).toBeNull();
  });

  it("cancels after confirming, then refreshes", async () => {
    const { client, call } = fake(false);
    const v = await mount(client);
    fireEvent.click(v.getByRole("button", { name: "Cancel" }));
    expect(v.getByRole("alertdialog").textContent).toContain("select pg_sleep(60)");
    await act(async () => fireEvent.click(v.getByRole("button", { name: "Cancel query" })));
    expect(call).toHaveBeenCalledWith({ op: "killOperation", id: "4242", terminate: false });
    expect(call.mock.calls.filter(([o]) => o.op === "overview")).toHaveLength(2);
    expect(v.getByRole("status").textContent).toContain("Cancelled the query on 4242");
  });

  it("does nothing when the confirmation is dismissed", async () => {
    const { client, call } = fake(false);
    const v = await mount(client);
    fireEvent.click(v.getByRole("button", { name: "Terminate" }));
    expect(v.getByRole("alertdialog").textContent).toContain("rolls back");
    await act(async () => fireEvent.keyDown(window, { key: "Escape" }));
    expect(call.mock.calls.some(([o]) => o.op === "killOperation")).toBe(false);
  });

  it("says so when the operation had already finished", async () => {
    const { client } = fake(false, false);
    const v = await mount(client);
    fireEvent.click(v.getByRole("button", { name: "Terminate" }));
    await act(async () => fireEvent.click(within(v.getByRole("alertdialog")).getByRole("button", { name: "Terminate" })));
    expect(v.getByRole("status").textContent).toContain("already finished");
  });
});

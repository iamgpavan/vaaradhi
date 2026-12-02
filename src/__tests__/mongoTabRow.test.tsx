// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { MongoWorkspace } from "../workspace/MongoWorkspace";
import { TabbarSlot } from "../tabbarSlot";
import type { SessionClient } from "../session";

afterEach(() => cleanup());

function client() {
  const call = vi.fn(async (req: { op: string; path?: string[] }) => {
    if (req.op === "browse") return req.path!.length ? [{ name: "orders", kind: "collection", leaf: true }] : [{ name: "app", kind: "database", leaf: false }];
    if (req.op === "sampleSchema") return { sampled: 1, fields: [] };
    if (req.op === "find") return { documents: [{ _id: 1 }], total: 1, elapsedMs: 1 };
    return [];
  });
  return { call, drafts: new Map(), cancel: vi.fn(), readOnly: true, prod: false } as unknown as SessionClient;
}

function WithSlot({ c }: { c: SessionClient }) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <div className="tabbar">
        <div className="tabbar-slot" ref={setSlot} />
      </div>
      <TabbarSlot.Provider value={slot}>
        <MongoWorkspace client={c} />
      </TabbarSlot.Provider>
    </>
  );
}

async function openOrders(v: ReturnType<typeof render>) {
  await act(async () => {});
  await act(async () => fireEvent.click(await v.findByText("app")));
  await act(async () => fireEvent.click(await v.findByText("orders")));
}

describe("MongoDB collection", () => {
  it("puts the title and Documents/Aggregate/Schema/Indexes switch in the connection's single tab row", async () => {
    const v = render(<WithSlot c={client()} />);
    await openOrders(v);
    const slot = v.container.querySelector(".tabbar .tabbar-slot")!;
    await waitFor(() => expect(slot.textContent).toContain("Documents"));
    expect(slot.textContent).toContain("Indexes");
    expect(slot.textContent).toContain("app.orders");
    expect(v.container.querySelectorAll(".doc > .doc-toolbar")).toHaveLength(0);
    // The layout switch moved to the end of the query bar.
    expect(v.container.querySelector(".qbar .qbar-tools")?.textContent).toContain("JSON");
  });

  it("falls back to its own toolbar without a tab bar", async () => {
    const v = render(<MongoWorkspace client={client()} />);
    await openOrders(v);
    await waitFor(() => expect(v.container.querySelector(".doc > .doc-toolbar")?.textContent).toContain("Documents"));
  });
});

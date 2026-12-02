// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, i) => ({ key: i, index: i, start: i * 28 })),
    getTotalSize: () => count * 28,
  }),
}));
import { parseQuery } from "../mongo/relaxed";
import { Documents, MongoWorkspace } from "../workspace/MongoWorkspace";
import type { SessionClient } from "../session";

afterEach(() => cleanup());

describe("shell-style query text", () => {
  const ok = (t: string) => {
    const p = parseQuery(t);
    if (!p.ok) throw new Error(p.error);
    return p.value;
  };
  it("accepts mongosh syntax", () => {
    expect(ok("{ status: 'active', age: { $gt: 30 }, }")).toEqual({ status: "active", age: { $gt: 30 } });
    expect(ok('{ _id: ObjectId("5f8702f9c1723edc6ce280f0") }')).toEqual({ _id: { $oid: "5f8702f9c1723edc6ce280f0" } });
    expect(ok("{ at: { $gte: ISODate('2024-01-02') } }")).toEqual({ at: { $gte: { $date: "2024-01-02T00:00:00Z" } } });
    expect(ok('{ at: new Date("2024-01-02T03:04:05Z") }')).toEqual({ at: { $date: "2024-01-02T03:04:05Z" } });
    expect(ok("{ name: /^ab\\/c/i, n: NumberLong(5), d: null, 'address.city': \"Pune\" }")).toEqual({
      name: { $regex: "^ab\\/c", $options: "i" },
      n: { $numberLong: "5" },
      d: null,
      "address.city": "Pune",
    });
    expect(ok('{"plain": "json"}')).toEqual({ plain: "json" });
    expect(ok("")).toEqual({});
  });
  it("explains what is wrong, and never evaluates code", () => {
    for (const bad of ["{ a: }", "{ a: 1", "[1]", "{ a: 1 } x", "{ a: process.exit() }", "{ a: 'x }"]) {
      const p = parseQuery(bad);
      expect(p.ok, bad).toBe(false);
    }
    const p = parseQuery("{ a: foo }");
    expect(!p.ok && p.error).toContain('Unknown value "foo"');
  });
});

describe("Mongo query bar", () => {
  const docs = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ _id: from + i, name: `n${from + i}` }));
  const mount = () => {
    const call = vi.fn(async (req: { op: string; skip?: number; limit: number }) => ({ documents: docs(Math.min(req.limit, 120 - (req.skip ?? 0)), req.skip ?? 0), total: 120, elapsedMs: 1 }));
    const client = { call, drafts: new Map(), cancel: vi.fn() } as unknown as SessionClient;
    const v = render(<Documents client={client} target={{ db: "app", collection: "orders" }} types={{}} />);
    return { v, call, last: () => call.mock.calls[call.mock.calls.length - 1][0] as Record<string, unknown> };
  };

  it("sends shell syntax as JSON, blocks invalid text, pages with skip", async () => {
    const { v, call, last } = mount();
    await waitFor(() => expect(call).toHaveBeenCalledTimes(1));
    expect(v.getByText(/1–50 of 120/)).toBeTruthy();

    const input = v.getByRole("textbox", { name: "Filter" });
    fireEvent.change(input, { target: { value: "{ status: " } });
    expect(v.getByRole("alert").textContent).toContain("Filter:");
    expect((v.getByRole("button", { name: /Find/ }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(input, { target: { value: "{ status: 'active' }" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(last()).toMatchObject({ op: "find", filter: '{"status":"active"}', skip: 0 });

    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: "Next page" }));
    });
    expect(last()).toMatchObject({ skip: 50, filter: '{"status":"active"}' });
    expect(v.getByText(/51–100 of 120/)).toBeTruthy();
  });

  it("clicking a column header sorts on the server", async () => {
    const { v, last } = mount();
    await waitFor(() => expect(v.container.querySelector(".dg-th")).toBeTruthy());
    const th = [...v.container.querySelectorAll(".dg-th")].find((h) => h.textContent?.startsWith("name"))!;
    await act(async () => {
      fireEvent.click(th);
    });
    expect((v.getByRole("textbox", { name: "Sort" }) as HTMLInputElement).value).toBe("{ name: 1 }");
    expect(last()).toMatchObject({ sort: '{"name":1}', skip: 0 });
  });
});

describe("Mongo layouts", () => {
  it("switches between table, JSON and tree from the collection toolbar", async () => {
    const call = vi.fn(async (req: { op: string; path?: string[] }) => {
      if (req.op === "browse") return req.path!.length ? [{ name: "orders", kind: "collection", leaf: true }] : [{ name: "app", kind: "database", leaf: false }];
      if (req.op === "sampleSchema") return { sampled: 1, fields: [] };
      if (req.op === "find") return { documents: [{ _id: { $oid: "5f8702f9c1723edc6ce280f0" }, n: 1 }], total: 1, elapsedMs: 1 };
      return [];
    });
    const client = { call, drafts: new Map(), cancel: vi.fn(), readOnly: true, prod: false } as unknown as SessionClient;
    const v = render(<MongoWorkspace client={client} />);
    await act(async () => {});
    await act(async () => {
      fireEvent.click(await v.findByText("app"));
    });
    await act(async () => {
      fireEvent.click(await v.findByText("orders"));
    });
    await waitFor(() => expect(v.container.querySelector(".dg-row")).toBeTruthy());
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: "JSON" }));
    });
    expect(v.container.querySelector(".json-body")?.textContent).toContain("5f8702f9c1723edc6ce280f0");
    // Every document has its own visible Copy button, in JSON view too.
    expect(v.getAllByRole("button", { name: "Copy" })).toHaveLength(1);
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: "Tree" }));
    });
    expect(v.container.querySelector(".tree-card-head")?.textContent).toContain('ObjectId("5f8702f9c1723edc6ce280f0")');

    // Copy: one field, one document, all shown documents.
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: "Copy n" }));
    });
    expect(writeText).toHaveBeenLastCalledWith("1");
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: "Copy" }));
    });
    expect(JSON.parse((writeText.mock.calls[writeText.mock.calls.length - 1] as unknown as [string])[0])).toEqual({ _id: { $oid: "5f8702f9c1723edc6ce280f0" }, n: 1 });
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: "Copy all" }));
    });
    expect(JSON.parse((writeText.mock.calls[writeText.mock.calls.length - 1] as unknown as [string])[0])).toHaveLength(1);
  });
});

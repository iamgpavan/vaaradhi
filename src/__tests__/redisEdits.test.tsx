// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CollectionEdit, KeyActions, StringEdit } from "../workspace/RedisEdit";
import type { SessionClient } from "../session";

afterEach(() => cleanup());

const mk = () => {
  const call = vi.fn(async (_req: Record<string, unknown>) => ({ key: "k" }));
  return { call, client: { call } as unknown as SessionClient, sent: () => call.mock.calls.map(([r]) => r) };
};

describe("Redis editors", () => {
  it("string: edits with the shown value as the expectation", async () => {
    const { client, sent } = mk();
    const onChanged = vi.fn();
    const v = render(<StringEdit client={client} keyName="greeting" value="hello" size={5} onChanged={onChanged} />);
    fireEvent.click(v.getByRole("button", { name: /Edit value/ }));
    fireEvent.change(v.getByRole("textbox", { name: "Value" }), { target: { value: "hi" } });
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: "Save" }));
    });
    expect(sent()).toEqual([{ op: "redisEdit", key: "greeting", action: "setString", value: "hi", expect: "hello" }]);
    expect(onChanged).toHaveBeenCalled();
  });

  it("string: a value shown only in part can't be edited", () => {
    const { client } = mk();
    const v = render(<StringEdit client={client} keyName="big" value="x" size={300000} onChanged={() => {}} />);
    expect(v.queryByRole("button", { name: /Edit value/ })).toBeNull();
    expect(v.getByText(/can't be edited here/)).toBeTruthy();
  });

  it("hash: add a field, edit one with expectation, remove after confirming", async () => {
    const { client, sent } = mk();
    const v = render(<CollectionEdit client={client} keyName="user:1" type="hash" value={[["name", "Asha"], ["age", "30"]]} onChanged={() => {}} />);
    fireEvent.change(v.getByRole("textbox", { name: "New field" }), { target: { value: "city" } });
    fireEvent.change(v.getByRole("textbox", { name: "New value" }), { target: { value: "Pune" } });
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: "Add" }));
    });
    fireEvent.click(v.getAllByRole("button", { name: "Edit" })[1]);
    fireEvent.change(v.getByRole("textbox", { name: "Edit value" }), { target: { value: "31" } });
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: "Save" }));
    });
    fireEvent.click(v.getAllByRole("button", { name: "Remove" })[0]);
    await act(async () => {
      fireEvent.click(within(v.getByRole("alertdialog")).getByRole("button", { name: "Remove" }));
    });
    expect(sent()).toEqual([
      { op: "redisEdit", key: "user:1", action: "hashSet", field: "city", value: "Pune", expect: null },
      { op: "redisEdit", key: "user:1", action: "hashSet", field: "age", value: "31", expect: "30" },
      { op: "redisEdit", key: "user:1", action: "hashDel", field: "name", expect: "Asha" },
    ]);
  });

  it("list: removing an item sends its index and value", async () => {
    const { client, sent } = mk();
    const v = render(<CollectionEdit client={client} keyName="q" type="list" value={["a", "b", "a"]} onChanged={() => {}} />);
    fireEvent.click(v.getAllByRole("button", { name: "Remove" })[2]);
    await act(async () => {
      fireEvent.click(within(v.getByRole("alertdialog")).getByRole("button", { name: "Remove" }));
    });
    expect(sent()).toEqual([{ op: "redisEdit", key: "q", action: "listRemove", index: 2, expect: "a" }]);
  });

  it("key: TTL in seconds; delete is in a menu and needs the name typed", async () => {
    const { client, sent } = mk();
    const onDeleted = vi.fn();
    const v = render(<KeyActions client={client} keyName="s" ttl={-1} onChanged={() => {}} onRenamed={() => {}} onDeleted={onDeleted} />);
    fireEvent.click(v.getByRole("button", { name: /TTL/ }));
    fireEvent.change(v.getByRole("textbox", { name: "TTL in seconds" }), { target: { value: "90" } });
    await act(async () => {
      fireEvent.click(v.getByRole("button", { name: "Set TTL" }));
    });
    // No delete button in the header: it's in the ⋯ menu.
    expect(v.queryByRole("button", { name: /^Delete/ })).toBeNull();
    fireEvent.click(v.getByRole("button", { name: "More key actions" }));
    fireEvent.click(v.getByRole("menuitem", { name: "Delete key…" }));
    const dlg = within(v.getByRole("alertdialog"));
    const go = dlg.getByRole("button", { name: "Delete key" }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.change(dlg.getByRole("textbox", { name: "Type the key name" }), { target: { value: "x" } });
    expect(go.disabled).toBe(true);
    fireEvent.change(dlg.getByRole("textbox", { name: "Type the key name" }), { target: { value: "s" } });
    await act(async () => {
      fireEvent.click(go);
    });
    expect(sent()).toEqual([
      { op: "redisEdit", key: "s", action: "expire", ttlMs: 90000 },
      { op: "redisEdit", key: "s", action: "delete" },
    ]);
    expect(onDeleted).toHaveBeenCalled();
  });
});

import { LiveNote } from "../workspace/RedisWorkspace";
describe("live tail note", () => {
  it("shows when the last entry was written and how many arrived", () => {
    const now = Date.now();
    const v = render(<LiveNote isStream lastAt={now - 8000} count={3} />);
    expect(v.container.textContent).toMatch(/Last entry .* · 8s ago · 3 new/);
    cleanup();
    const w = render(<LiveNote isStream count={0} newestId={`${now - 65000}-0`} />);
    expect(w.container.textContent).toMatch(/Last entry .* · 1m 5s ago/);
    cleanup();
    expect(render(<LiveNote isStream={false} count={0} />).container.textContent).toBe("Waiting for changes…");
  });
});

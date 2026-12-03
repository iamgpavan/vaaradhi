// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { createRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));

import type { SavedQuery } from "../api";
import { SavedPanel } from "../pg/SavedPanel";
import { SqlEditor, type SqlEditorHandle } from "../pg/SqlEditor";

const q = (id: string, name: string, folder?: string): SavedQuery => ({ id, profileId: null, name, sql: `select '${name}'`, folder: folder ?? null, updatedAt: 0 });
const saved = [q("1", "Loose"), q("2", "Daily", "Reports"), q("3", "Weekly", "Reports"), q("4", "Locks", "Ops")];

describe("Saved panel", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    invoke.mockResolvedValue({});
  });

  it("groups by folder, folders first, and collapses them", () => {
    const v = render(<SavedPanel saved={saved} engine="postgres" onOpen={() => {}} onInsert={() => {}} onChanged={() => {}} />);
    const folders = v.getAllByRole("button", { expanded: true }).map((b) => b.textContent);
    expect(folders).toEqual(["Ops1", "Reports2"]);
    fireEvent.click(v.getByRole("button", { name: /Reports/ }));
    expect(v.queryByText("Daily")).toBeNull();
    expect(v.getByText("Loose")).toBeTruthy();
  });

  it("moves a query to a folder once, on Enter", async () => {
    const changed = vi.fn();
    const v = render(<SavedPanel saved={saved} engine="postgres" onOpen={() => {}} onInsert={() => {}} onChanged={changed} />);
    const row = v.getByText("Loose").closest(".history-item") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Move to folder" }));
    const input = v.getByRole("combobox", { name: "Folder" });
    fireEvent.change(input, { target: { value: "Ops" } });
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    const ups = invoke.mock.calls.filter(([c]) => c === "saved_upsert");
    expect(ups).toHaveLength(1);
    expect(ups[0][1]).toMatchObject({ query: { id: "1", name: "Loose", folder: "Ops" } });
    expect(changed).toHaveBeenCalled();
  });

  it("Escape abandons a rename", async () => {
    const v = render(<SavedPanel saved={saved} engine="postgres" onOpen={() => {}} onInsert={() => {}} onChanged={() => {}} />);
    const row = v.getByText("Loose").closest(".history-item") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Rename saved query" }));
    const input = v.getByRole("textbox", { name: "Query name" });
    fireEvent.change(input, { target: { value: "New" } });
    await act(async () => fireEvent.keyDown(input, { key: "Escape" }));
    expect(invoke.mock.calls.some(([c]) => c === "saved_upsert")).toBe(false);
  });

  it("offers engine snippets that insert at the cursor", () => {
    const onInsert = vi.fn();
    const v = render(<SavedPanel saved={[]} engine="postgres" onOpen={() => {}} onInsert={onInsert} onChanged={() => {}} />);
    fireEvent.click(v.getByRole("button", { name: /Snippets/ }));
    fireEvent.click(v.getByText("Unused indexes"));
    expect(onInsert.mock.calls[0][0]).toContain("pg_stat_user_indexes");
    cleanup();
    const r = render(<SavedPanel saved={[]} engine="redis" onOpen={() => {}} onInsert={onInsert} onChanged={() => {}} />);
    expect(r.queryByRole("button", { name: /Snippets/ })).toBeNull();
  });

  it("the editor inserts a snippet on its own line", () => {
    let value = "select 1;";
    const ref = createRef<SqlEditorHandle>();
    const v = render(<SqlEditor ref={ref} value={value} onChange={(x) => (value = x)} onRun={() => {}} onRunAll={() => {}} schema={[]} />);
    const area = v.getByLabelText("SQL editor") as HTMLTextAreaElement;
    area.setSelectionRange(value.length, value.length);
    act(() => ref.current!.insert("select 2;"));
    expect(value).toBe("select 1;\nselect 2;");
  });
});

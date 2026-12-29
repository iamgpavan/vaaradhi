// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, i) => ({ key: i, index: i, start: i * 28 })),
    getTotalSize: () => count * 28,
  }),
}));

import { DataGrid } from "../grid/DataGrid";
import { TableDoc } from "../pg/TableDoc";
import { SessionClient } from "../session";

const writeText = vi.fn(async () => {});
const files: { name: string; text: string }[] = [];
const rows: (string | null)[][] = [
  ["1", "Ann", "ann@x.io"],
  ["2", "Bob", null],
];
const markdown = "| id | name | email |\n| --- | --- | --- |\n| 1 | Ann | ann@x.io |\n| 2 | Bob | NULL |";
const sqlLoaded = `INSERT INTO "public"."users" ("id", "name", "email") VALUES\n('1', 'Ann', 'ann@x.io'),\n('2', 'Bob', NULL);\n`;
const sqlWithNew = `INSERT INTO "public"."users" ("name") VALUES\n('Cy');\n\n${sqlLoaded}`;

beforeEach(() => {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  invoke.mockImplementation((cmd: string, a?: unknown, opts?: { headers: Record<string, string> }) => {
    if (cmd === "export_file") {
      const name = opts!.headers["x-file-name"];
      files.push({ name, text: new TextDecoder().decode(a as Uint8Array) });
      return Promise.resolve(`/d/${name}`);
    }
    if (cmd !== "session_call") return Promise.resolve(undefined);
    const op = (a as { op: { op: string } }).op.op;
    if (op === "tableRows")
      return Promise.resolve({ columns: ["id", "name", "email"].map((name) => ({ name, type: "text" })), rows, total: rows.length, estimated: false, elapsedMs: 1 });
    if (op === "tableStructure") return Promise.resolve({ columns: [{ name: "id", primaryKey: true }] });
    return Promise.resolve([]);
  });
});

afterEach(() => {
  cleanup();
  invoke.mockReset();
  writeText.mockClear();
  files.length = 0;
});

const mount = async () => {
  let v!: ReturnType<typeof render>;
  await act(async () => {
    v = render(
      <TableDoc
        client={new SessionClient({ sessionId: "s1", engine: "postgres", server: "PostgreSQL 16", database: "app", readOnly: false }, "p1", () => {})}
        schema="public"
        table="users"
        active
      />,
    );
  });
  await act(async () => {});
  return v;
};
const cells = (v: ReturnType<typeof render>, r: number) => [...v.container.querySelectorAll(".dg-row")[r].querySelectorAll(".dg-cell:not(.dg-num)")] as HTMLElement[];
const pick = async (v: ReturnType<typeof render>, r: number, c: number, label: string) => {
  fireEvent.contextMenu(cells(v, r)[c]);
  await act(async () => fireEvent.click(v.getByRole("menuitem", { name: label })));
};
const stageNewRow = (v: ReturnType<typeof render>) => {
  fireEvent.click(v.getByRole("button", { name: "Add row" }));
  fireEvent.doubleClick(cells(v, 0)[1]);
  const input = v.container.querySelector(".dg-cell.editing textarea") as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "Cy" } });
  fireEvent.keyDown(input, { key: "Enter" });
};
const notice = (v: ReturnType<typeof render>) => v.container.querySelector(".dg-notice")?.textContent;

describe("grid export menu", () => {
  it("Copy all as Markdown and Export Markdown to Downloads write the loaded rows", async () => {
    const v = await mount();
    await pick(v, 0, 0, "Copy all as Markdown");
    expect(writeText).toHaveBeenCalledWith(markdown);
    await pick(v, 0, 0, "Export Markdown to Downloads");
    expect(files).toEqual([{ name: "public.users.md", text: markdown }]);
    expect(notice(v)).toContain("Saved 2 rows to /d/public.users.md");
  });

  it("Export SQL INSERT to Downloads leaves a new row's unset columns to their defaults", async () => {
    const v = await mount();
    stageNewRow(v);
    await pick(v, 0, 1, "Export SQL INSERT to Downloads");
    expect(files).toEqual([{ name: "public.users.sql", text: sqlWithNew }]);
    expect(notice(v)).toContain("Saved 3 rows to /d/public.users.sql");
  });

  it("Copy all as SQL INSERT leaves a new row's unset columns to their defaults", async () => {
    const v = await mount();
    stageNewRow(v);
    await pick(v, 0, 1, "Copy all as SQL INSERT");
    expect(writeText).toHaveBeenCalledWith(sqlWithNew);
  });

  it("Export SQL INSERT to Downloads keeps every column of a loaded row, NULLs included", async () => {
    const v = await mount();
    await pick(v, 0, 0, "Export SQL INSERT to Downloads");
    expect(files).toEqual([{ name: "public.users.sql", text: sqlLoaded }]);
  });

  it("hides the SQL items without an insert target, keeping Markdown", async () => {
    const v = render(<DataGrid columns={[{ name: "id" }]} rows={[["1"]]} />);
    fireEvent.contextMenu(v.container.querySelector(".dg-row .dg-cell:not(.dg-num)")!);
    expect(v.getByRole("menuitem", { name: "Copy all as Markdown" })).toBeTruthy();
    expect(v.getByRole("menuitem", { name: "Export Markdown to Downloads" })).toBeTruthy();
    expect(v.queryByRole("menuitem", { name: "Copy all as SQL INSERT" })).toBeNull();
    expect(v.queryByRole("menuitem", { name: "Export SQL INSERT to Downloads" })).toBeNull();
  });
});

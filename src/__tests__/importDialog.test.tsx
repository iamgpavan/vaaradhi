// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...a: unknown[]) => invoke(...a),
  Channel: class {
    onmessage?: (p: unknown) => void;
  },
}));

import { ImportDialog } from "../ImportDialog";
import { approxRecords, detectDelimiter, guessFormat, parseCsv, preview } from "../importParse";
import { SessionClient } from "../session";

describe("import parsing", () => {
  it("parses quoted CSV, skips blank lines, and drops a cut last record", () => {
    expect(parseCsv('a,b\r\n1,"x, ""y""\nz"\n\n2,', ",", 10, true)).toEqual([["a", "b"], ["1", 'x, "y"\nz'], ["2", ""]]);
    expect(parseCsv("a,b\n1,2\n3,", ",", 10)).toEqual([["a", "b"], ["1", "2"]]);
  });

  it("detects delimiter and format", () => {
    expect(detectDelimiter("a;b;c\n1,2")).toBe(";");
    expect(detectDelimiter("a\tb")).toBe("\t");
    expect(detectDelimiter("single")).toBe(",");
    expect(guessFormat("x.ndjson", "")).toBe("json");
    expect(guessFormat("data", "  [{}]")).toBe("json");
    expect(guessFormat("x.tsv", "[")).toBe("csv");
  });

  it("previews CSV without a header and JSON with mixed keys", () => {
    const c = preview("csv", "", { delimiter: ",", header: false, whole: "1,2\n3\n" });
    expect(c.columns).toEqual(["Column 1", "Column 2"]);
    expect(c.rows).toEqual([["1", "2"], ["3", null]]);
    const j = preview("json", "", { delimiter: ",", header: true, whole: '[{"a":1},{"b":{"x":true},"a":null}]' });
    expect(j.columns).toEqual(["a", "b"]);
    expect(j.rows).toEqual([["1", null], [null, '{"x":true}']]);
    expect(j.total).toBe(2);
    // A big JSON array can't be previewed from its head.
    expect(() => preview("json", "[{", { delimiter: ",", header: true })).toThrow(/too large/);
    expect(approxRecords(new TextEncoder().encode("h\n1\n2"), "csv", true)).toBe(2);
  });
});

describe("ImportDialog", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
  });

  const client = () => new SessionClient({ sessionId: "s", engine: "postgres", server: "x", database: "app", readOnly: false }, "p", () => {});

  it("maps columns by name, confirms, and sends the spec", async () => {
    invoke.mockImplementation(async (cmd: string) => (cmd === "import_stage" ? "stage-1" : cmd === "import_rows" ? { inserted: 2 } : undefined));
    const onImported = vi.fn();
    const v = render(
      <ImportDialog
        client={client()}
        target={{ kind: "table", schema: "public", table: "users", columns: [{ name: "id", type: "int4" }, { name: "Name" }, { name: "email" }] }}
        onClose={() => {}}
        onImported={onImported}
      />,
    );
    const file = new File(["id;name;extra\n1;Asha;x\n2;Ravi;y\n"], "users.csv", { type: "text/csv" });
    await act(async () => fireEvent.change(v.getByLabelText("Import file"), { target: { files: [file] } }));
    await vi.waitFor(() => expect((v.getByLabelText("Source for Name") as HTMLSelectElement).value).toBe("name"));
    expect((v.getByLabelText("Source for id") as HTMLSelectElement).value).toBe("id");
    expect((v.getByLabelText("Source for email") as HTMLSelectElement).value).toBe("");
    expect(v.getByText("Asha")).toBeTruthy();

    await act(async () => fireEvent.click(v.getByRole("button", { name: "Import" })));
    const dlg = v.getByRole("alertdialog");
    expect(dlg.textContent).toContain("about 2 rows into public.users");
    await act(async () => fireEvent.click(within(dlg).getByRole("button", { name: "Import" })));
    await vi.waitFor(() => expect(v.getByRole("status").textContent).toContain("Imported 2 rows"));

    const call = invoke.mock.calls.find((c) => c[0] === "import_rows")![1];
    expect(call.staged).toBe("stage-1");
    expect(call.op).toEqual({ op: "importRows", schema: "public", table: "users" });
    expect(call.spec).toMatchObject({
      format: "csv",
      delimiter: ";",
      header: true,
      mapping: [
        { column: "id", source: "id" },
        { column: "Name", source: "name" },
      ],
    });
    expect(onImported).toHaveBeenCalled();
  });

  it("shows the backend error and imports nothing when cancelled", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "import_stage") return "s";
      if (cmd === "import_rows") throw { code: "connection", message: "row 7: bad date" };
    });
    const v = render(<ImportDialog client={client()} target={{ kind: "collection", db: "d", collection: "c" }} onClose={() => {}} onImported={() => {}} />);
    await act(async () => fireEvent.change(v.getByLabelText("Import file"), { target: { files: [new File(['{"a":1}\n'], "x.ndjson")] } }));
    await vi.waitFor(() => expect(v.getByText(/First keys: a/)).toBeTruthy());
    // Cancel the confirmation: nothing is sent.
    await act(async () => fireEvent.click(v.getByRole("button", { name: "Import" })));
    await act(async () => fireEvent.click(within(v.getByRole("alertdialog")).getByRole("button", { name: "Cancel" })));
    expect(invoke.mock.calls.some((c) => c[0] === "import_stage")).toBe(false);
    await act(async () => fireEvent.click(v.getByRole("button", { name: "Import" })));
    await act(async () => fireEvent.click(within(v.getByRole("alertdialog")).getByRole("button", { name: "Import" })));
    await vi.waitFor(() => expect(v.getByRole("status").textContent).toContain("row 7: bad date"));
    expect(invoke.mock.calls.find((c) => c[0] === "import_rows")![1].spec.mapping).toEqual([]);
  });
});

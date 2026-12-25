import { describe, expect, it } from "vitest";
import { toCsv, toJson, toMarkdown, toTsv } from "../grid/copy";

const cols = ["id", "note"];
const rows = [
  ["1", 'say "hi", ok'],
  ["2", null],
  ["3", "a|b\nc"],
];

describe("grid copy formats", () => {
  it("TSV flattens tabs and newlines, NULL is empty", () => {
    expect(toTsv(cols, rows)).toBe('id\tnote\n1\tsay "hi", ok\n2\t\n3\ta|b c');
    expect(toTsv(cols, [rows[0]], false)).toBe('1\tsay "hi", ok');
  });
  it("CSV quotes per RFC 4180", () => {
    expect(toCsv(cols, rows)).toBe('id,note\r\n1,"say ""hi"", ok"\r\n2,\r\n3,"a|b\nc"\r\n');
  });
  it("JSON keeps NULL as null", () => {
    expect(JSON.parse(toJson(cols, rows))[1]).toEqual({ id: "2", note: null });
    // `select a.id, b.id …`: both columns are kept.
    expect(JSON.parse(toJson(["id", "id"], [["1", "2"]]))).toEqual([{ id: "1", id_2: "2" }]);
  });
  it("Markdown escapes pipes and newlines", () => {
    expect(toMarkdown(cols, rows).split("\n")[4]).toBe("| 3 | a\\|b<br>c |");
    // A value's own backslash is escaped, so it can't cancel the pipe's escape.
    expect(toMarkdown(["v"], [["a\\|b\rc\\"]]).split("\n")[2]).toBe("| a\\\\\\|b<br>c\\\\ |");
  });
});

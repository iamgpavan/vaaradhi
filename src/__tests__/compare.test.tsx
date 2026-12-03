// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ComparePanel } from "../pg/ComparePanel";
import { compare, defaultKey, type Side } from "../pg/compare";

const before: Side = {
  columns: ["id", "name", "score"],
  rows: [
    ["1", "Asha", "9"],
    ["2", "Ravi", null],
    ["3", "Meera", "8"],
    ["4", "Dup", "1"],
    ["4", "Dup again", "1"],
  ],
};
const after: Side = {
  columns: ["id", "name", "email"],
  rows: [
    ["1", "Asha", "a@x"],
    ["2", "Ravi", "r@x"],
    ["3", "Meera K", "m@x"],
    ["5", "New", ""],
    ["4", "Dup", "d@x"],
  ],
};

describe("compare", () => {
  afterEach(cleanup);

  it("matches on the key and reports changes, additions, removals", () => {
    expect(defaultKey(before.columns, after.columns)).toEqual(["id"]);
    const d = compare(before, after, ["id"]);
    expect(d.changed).toEqual([{ left: 2, right: 2, cells: ["name"] }]);
    expect(d.added).toEqual([3]);
    expect(d.removed).toEqual([]);
    expect(d.same).toBe(2);
    // Key 4 repeats on the left: none of its rows are matched.
    expect(d.duplicates).toBe(3);
    expect(d.onlyLeft).toEqual(["score"]);
    expect(d.onlyRight).toEqual(["email"]);
  });

  it("tells NULL from empty and supports composite keys", () => {
    const a: Side = { columns: ["k", "v"], rows: [["a", null], ["b", ""]] };
    const b: Side = { columns: ["k", "v"], rows: [["a", ""], ["b", ""]] };
    expect(compare(a, b, ["k"]).changed).toEqual([{ left: 0, right: 0, cells: ["v"] }]);
    const d = compare(a, b, ["k", "v"]);
    expect([d.added.length, d.removed.length, d.same]).toEqual([1, 1, 1]);
    expect(() => compare(a, b, [])).toThrow(/key column/);
    expect(() => compare(a, { columns: ["x"], rows: [] }, ["k"])).toThrow(/not in both/);
  });

  it("renders counts, filters and the old value of changed cells", () => {
    const v = render(<ComparePanel pinned={{ ...before, label: "select 1" }} current={{ ...after, label: "select 2" }} onUnpin={() => {}} />);
    expect(v.getByRole("status").textContent).toContain("2 differences");
    expect(v.getByText("Meera K").closest("td")?.getAttribute("title")).toBe("was: Meera");
    fireEvent.click(v.getByRole("button", { name: "1 added" }));
    expect(v.queryByText("Meera K")).toBeNull();
    expect(v.getByText("New")).toBeTruthy();
    // Switching the key to name: every renamed row becomes an add + remove.
    fireEvent.click(v.getByRole("checkbox", { name: "id" }));
    fireEvent.click(v.getByRole("checkbox", { name: "name" }));
    expect(v.getByRole("button", { name: /added/ }).textContent).toBe("2 added");
  });
});

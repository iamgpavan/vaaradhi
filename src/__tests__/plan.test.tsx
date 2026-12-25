// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { flatten, parsePlan, totalRows, type PlanNode } from "../pg/plan";
import { PlanView } from "../pg/PlanView";
import { PLANS } from "./fixtures/plans";

const read = (text: string) => parsePlan(text.split("\n"))!;
const find = (n: PlanNode, title: string) => flatten(n).find((x) => x.title.startsWith(title))!;
const notes = (n: PlanNode) => n.notes.map((x) => x.text);

describe("parsePlan", () => {
  it("keeps every step of every captured plan, with shares that add up", () => {
    for (const [name, text] of Object.entries(PLANS)) {
      const { root } = read(text);
      const steps = text.split("\n").filter((l) => /\(cost=[\d.]+\.\.[\d.]+ rows=/.test(l)).length;
      expect(flatten(root).length, name).toBe(steps);
      expect(flatten(root).reduce((s, n) => s + n.share, 0), name).toBeCloseTo(1);
    }
  });

  it("nests inputs and charges each step only for its own work", () => {
    const { root, timed, summary } = read(PLANS.parallelAnalyze);
    expect(timed).toBe(true);
    expect(root.title).toBe("Sort");
    const join = find(root, "Hash Join");
    expect(join.children.map((c) => c.title)).toEqual(["Parallel Seq Scan on orders o", "Hash"]);
    // Two processes ran the join at once: 11.863 − 4.455 − 0.198, not twice that.
    expect(join.self).toBeCloseTo(7.21, 2);
    expect(totalRows(join)).toBe(196_000);
    // Never more than the query took.
    expect(flatten(root).reduce((s, n) => s + n.self, 0)).toBeLessThan(22.5);
    expect(summary[summary.length - 1]).toBe("Execution Time: 22.416 ms");
    expect(join.details).toEqual(["Hash Cond: (o.customer_id = c.id)", "Buffers: shared hit=1390"]);
  });

  it("puts CTEs and subplans under their owner and counts their time once", () => {
    const { root } = read(PLANS.cteSub);
    expect(root.children.map((c) => [c.role, c.title.split(" on ")[0]])).toEqual([
      ["CTE big", "Seq Scan"],
      ["InitPlan 3", "Aggregate"],
      [undefined, "CTE Scan"],
    ]);
    expect(find(root, "CTE Scan").children[0].role).toBe("SubPlan 2");
    expect(flatten(root).reduce((s, n) => s + n.self, 0)).toBeLessThan(32.4);
    // 32.293 less the CTE (6.091), the InitPlan (13.502) and 20 subplan runs (0.04).
    expect(find(root, "CTE Scan").self).toBeCloseTo(12.66);
  });

  it("finds an InitPlan's reader in PostgreSQL 17's wording too", () => {
    const { root } = read(PLANS.cteSub.replace(" (returns $2)", "").replace("total > $2", "total > (InitPlan 3).col1"));
    expect(find(root, "CTE Scan").self).toBeCloseTo(12.66);
  });

  it("uses cost when the query wasn't run", () => {
    const { root, timed } = read(PLANS.plain);
    expect(timed).toBe(false);
    const heaviest = flatten(root).reduce((a, b) => (b.self > a.self ? b : a));
    expect(heaviest.title).toBe("Parallel Seq Scan on orders o");
    expect(heaviest.self).toBeCloseTo(2814.59);
  });

  it("points out estimates that are far off, but not under a LIMIT", () => {
    expect(notes(read(PLANS.misestimate).root)).toContain("Planner expected 5 rows, got 98,000");
    expect(flatten(read(PLANS.spillLimit).root).flatMap(notes)).toEqual(["Full table scan"]);
  });

  it("points out wasted reads and work on disk", () => {
    const { root } = read(
      [
        "Sort  (cost=10.00..20.00 rows=40 width=4) (actual time=9.000..9.500 rows=40.00 loops=1)",
        "  Sort Method: external merge  Disk: 2048kB",
        "  ->  Seq Scan on t  (cost=0.00..9.00 rows=40 width=4) (actual time=0.010..5.000 rows=40.00 loops=1)",
        "        Filter: (a = 1)",
        "        Rows Removed by Filter: 99960",
      ].join("\n"),
    );
    expect(notes(root)).toEqual(["Sorted on disk"]);
    expect(notes(root.children[0])).toEqual(["Reads 100,000 rows to keep 40", "Full table scan"]);
  });

  it("is not confused by text inside conditions", () => {
    const { root } = read(PLANS.never);
    expect(root.children).toHaveLength(2);
    expect(root.children[1].neverRun).toBe(true);
    expect(read(PLANS.multiline).root.details).toEqual(["Filter: (city = 'a", "b  (x)'::text)"]);
  });

  it("returns null for anything else", () => {
    expect(parsePlan([])).toBeNull();
    expect(parsePlan(["SCAN orders", "SEARCH customers USING INDEX x"])).toBeNull();
    expect(parsePlan(['[{"Plan": {}}]'])).toBeNull();
  });
});

describe("PlanView", () => {
  afterEach(cleanup);
  const view = (text: string) => render(<PlanView lines={text.split("\n")} />);

  it("opens the heaviest step and keeps the server's text a click away", () => {
    const v = view(PLANS.misestimate);
    expect(v.getByText(/Rows Removed by Filter: 102000/)).toBeTruthy();
    fireEvent.click(v.getByRole("button", { name: /Seq Scan on orders/ }));
    expect(v.queryByText(/Rows Removed by Filter/)).toBeNull();
    fireEvent.click(v.getByRole("button", { name: "Text" }));
    expect(v.container.querySelector("pre")!.textContent).toBe(PLANS.misestimate);
  });

  it("says that an estimate is not a time", () => {
    const v = view(PLANS.plain);
    expect(v.getByText(/planner's estimate/)).toBeTruthy();
    expect(v.queryByText("Loops")).toBeNull();
  });

  it("shows other engines' plans as they are", () => {
    const v = view("SCAN orders");
    expect(v.getByText("SCAN orders")).toBeTruthy();
    expect(v.queryByRole("button")).toBeNull();
  });
});

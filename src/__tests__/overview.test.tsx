// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { OverviewDoc, type Section } from "../pg/OverviewDoc";
import type { SessionClient } from "../session";

const sections: Section[] = [
  {
    title: "Server",
    facts: [
      ["Version", "16.10"],
      ["Connections", "90 / 100", { fraction: 0.9, level: "warn" }],
    ],
  },
  {
    title: "Largest tables",
    columns: ["Schema", "Table", "Total"],
    rows: [
      ["public", "orders", "3 MB"],
      ["public", "users", "1 MB"],
    ],
    chart: { label: [0, 1], total: 2, series: ["Data", "Indexes"], unit: "bytes", values: [[2048, 1024], [1024, 0]] },
  },
  {
    title: "Indexes",
    columns: ["Index", "Size", "Hint"],
    rows: [
      ["orders_pkey", "2 MB", null],
      ["orders_x", "1 MB", "unused"],
    ],
    inlineBar: { column: 1, values: [2, 1] },
    statusColumn: 2,
  },
  { title: "Active queries", error: "permission denied" },
];

const client = { call: async () => ({ sections }) } as unknown as SessionClient;

describe("overview", () => {
  afterEach(cleanup);

  it("draws meters, stacked bars, inline bars and warnings from the sections", async () => {
    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(<OverviewDoc client={client} />);
    });
    const root = view!.container;

    const meter = root.querySelector('[role="meter"]')!;
    expect(meter.className).toContain("warn");
    expect(meter.getAttribute("aria-valuenow")).toBe("90");
    expect(root.textContent).toContain("Check");

    // One bar per row, scaled to the largest total; zero segments are skipped.
    const bars = root.querySelectorAll<HTMLElement>(".hbars-bar");
    expect(bars).toHaveLength(2);
    expect(bars[0].style.width).toBe("100%");
    expect(parseFloat(bars[1].style.width)).toBeCloseTo((1024 / 3072) * 100, 3);
    expect(bars[1].querySelectorAll(".hbars-seg")).toHaveLength(1);
    expect(bars[0].querySelector(".hbars-seg")!.getAttribute("title")).toBe("public.orders · Data: 2.0 KB");

    expect(root.querySelectorAll(".inline-bar")).toHaveLength(2);
    expect(root.querySelectorAll(".status-tag")).toHaveLength(1);
    expect(root.textContent).toContain("permission denied");
  });
});

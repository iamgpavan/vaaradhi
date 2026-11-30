// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RedisInfo, type Info } from "../workspace/RedisInfo";
import { humanize, unpack } from "../workspace/redisFormat";
import type { SessionClient } from "../session";

const first: Info = {
  server: { redis_version: "7.2.4", uptime_in_seconds: "90061" },
  memory: { used_memory: "2097152", used_memory_human: "2.00M", mem_fragmentation_ratio: "1.20" },
  stats: { total_commands_processed: "100", rdb_last_save_time: "1700000000" },
  commandstats: {
    cmdstat_get: "calls=5,usec=50,usec_per_call=10.00",
    cmdstat_set: "calls=40,usec=4000,usec_per_call=100.00",
  },
};
const second: Info = { ...first, stats: { ...first.stats, total_commands_processed: "130" } };

function fakeClient(replies: Info[]) {
  let i = 0;
  return { call: async () => replies[Math.min(i++, replies.length - 1)] } as unknown as SessionClient;
}

describe("Redis INFO view", () => {
  afterEach(cleanup);

  it("reads values in human terms", () => {
    expect(humanize("uptime_in_seconds", "90061", {})).toBe("1 d 1 h");
    expect(humanize("used_memory", "2097152", { used_memory_human: "2.00M" })).toBeUndefined();
    expect(humanize("total_net_input_bytes", "2097152", {})).toBe("2.0 MB");
    expect(humanize("rdb_last_save_time", "1700000000", {})).toBe(new Date(1700000000 * 1000).toLocaleString());
    expect(humanize("connected_clients", "3", {})).toBeUndefined();
    expect(unpack("calls=4,usec=1102")).toEqual({ calls: "4", usec: "1102" });
  });

  it("searches, sorts packed sections and shows changes after a refresh", async () => {
    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(<RedisInfo client={fakeClient([first, second])} />);
    });
    const root = view!.container;

    // commandstats is a table sorted by calls, busiest first.
    fireEvent.click([...root.querySelectorAll(".info-card-head")].find((b) => b.textContent?.startsWith("commandstats"))!);
    const cmds = [...root.querySelectorAll(".info-table.packed tbody tr td:first-child")].map((td) => td.textContent);
    expect(cmds).toEqual(["set", "get"]);

    fireEvent.change(root.querySelector(".info-search input")!, { target: { value: "frag" } });
    const chips = [...root.querySelectorAll(".info-chip")].map((c) => c.textContent);
    expect(chips).toEqual(["memory1/3"]);
    expect(root.querySelector("mark")!.textContent).toBe("frag");
    fireEvent.change(root.querySelector(".info-search input")!, { target: { value: "" } });

    await act(async () => {
      fireEvent.click(view!.getByText("Refresh"));
    });
    const changed = root.querySelector("tr.changed")!;
    expect(changed.textContent).toContain("total_commands_processed");
    expect(changed.querySelector(".info-delta")!.textContent).toBe("+30");
  });

  it("opens and closes a section when its header is clicked", async () => {
    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(<RedisInfo client={fakeClient([first])} />);
    });
    // commandstats starts closed (only server, memory and stats open by default).
    const head = [...view!.container.querySelectorAll<HTMLButtonElement>(".info-card-head")].find((b) => b.textContent?.startsWith("commandstats"))!;
    const card = head.closest(".info-card")!;
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(card.querySelector("table")).toBeNull();
    fireEvent.click(head);
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(card.querySelector("table.packed")).not.toBeNull();
    fireEvent.click(head);
    expect(card.querySelector("table")).toBeNull();
  });
});

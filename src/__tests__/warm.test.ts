import { describe, expect, it } from "vitest";
import { holdUnseen, KEEP_WARM, Parking, touch, warmSet } from "../warm";

const idle = () => false;

describe("touch", () => {
  it("moves the id to the front without duplicates", () => {
    expect(touch(["a", "b", "c"], "c")).toEqual(["c", "a", "b"]);
    expect(touch([], "a")).toEqual(["a"]);
  });
});

describe("warmSet", () => {
  it("keeps the active connection plus the most recent others", () => {
    const mru = ["d", "c", "b", "a"];
    expect([...warmSet(mru, ["a", "b", "c", "d"], "d", idle, 2)].sort()).toEqual(["b", "c", "d"]);
  });
  it("defaults to the active connection plus three others", () => {
    expect(KEEP_WARM).toBe(3);
    const mru = ["e", "d", "c", "b", "a"];
    expect([...warmSet(mru, ["a", "b", "c", "d", "e"], "e", idle)].sort()).toEqual(["b", "c", "d", "e"]);
  });
  it("on Home, keeps only the most recent few", () => {
    expect([...warmSet(["c", "b", "a"], ["a", "b", "c"], undefined, idle, 2)].sort()).toEqual(["b", "c"]);
  });
  it("never evicts a connection with work in flight", () => {
    const w = warmSet(["d", "c", "b", "a"], ["a", "b", "c", "d"], "d", (id) => id === "a");
    expect(w.has("a")).toBe(true);
  });
  it("ignores ids that are no longer open", () => {
    expect([...warmSet(["x", "a"], ["a"], "a", idle)]).toEqual(["a"]);
  });
  it("keeps the active connection even before it is in the MRU list", () => {
    expect(warmSet([], ["a"], "a", idle).has("a")).toBe(true);
  });
});

describe("Parking", () => {
  it("returns the parked snapshot until dropped", () => {
    const p = new Parking();
    p.park("p1", { n: 1 });
    expect(p.get("p1")).toEqual({ n: 1 });
    expect(p.get("p1")).toEqual({ n: 1 });
    p.drop("p1");
    expect(p.get("p1")).toBeUndefined();
  });
});

describe("holdUnseen", () => {
  it("holds a connection left busy until it is viewed again", () => {
    const held = new Set<string>();
    let busy = true;
    holdUnseen(held, ["a", "b"], "b", (id) => id === "a" && busy); // switched away from a mid-query
    expect(held.has("a")).toBe(true);
    busy = false; // query finished while a was hidden
    holdUnseen(held, ["a", "b"], "b", () => false);
    expect(held.has("a")).toBe(true); // result not seen yet: still held
    holdUnseen(held, ["a", "b"], "a", () => false);
    expect(held.has("a")).toBe(false);
  });
  it("drops connections that were closed", () => {
    const held = new Set(["a"]);
    holdUnseen(held, ["b"], "b", () => false);
    expect(held.size).toBe(0);
  });
});

describe("Parking late delivery", () => {
  it("queues items until a view mounts, then hands them over", () => {
    const p = new Parking();
    p.deliver("p1", 1);
    const got: unknown[] = [];
    const stop = p.receive("p1", (x) => got.push(x));
    expect(got).toEqual([1]);
    p.deliver("p1", 2);
    expect(got).toEqual([1, 2]);
    stop();
    p.deliver("p1", 3);
    expect(got).toEqual([1, 2]);
    p.drop("p1");
    const later: unknown[] = [];
    p.receive("p1", (x) => later.push(x));
    expect(later).toEqual([]);
  });
});

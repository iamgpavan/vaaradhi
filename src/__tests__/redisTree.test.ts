import { describe, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
import { buildTree } from "../workspace/RedisWorkspace";

const k = (key: string) => ({ key, type: "string", ttl: -1 });

describe("buildTree", () => {
  it("groups keys into ':' folders with counts", () => {
    const t = buildTree([k("user:1:name"), k("user:1:email"), k("user:2:name"), k("session:x"), k("plain")]);
    expect(t.count).toBe(5);
    expect(t.keys.map((x) => x.key)).toEqual(["plain"]);
    const user = t.folders.get("user")!;
    expect(user.count).toBe(3);
    expect(user.folders.get("1")!.keys.map((x) => x.key)).toEqual(["user:1:name", "user:1:email"]);
    expect(t.folders.get("session")!.keys).toHaveLength(1);
  });
});

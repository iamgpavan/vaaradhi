// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import { SchemaPicker } from "../pg/SchemaPicker";
import { SessionClient } from "../session";
import type { SessionInfo } from "../api";

const info = (id: string): SessionInfo => ({ sessionId: id, engine: "postgres", server: "PostgreSQL 16", database: "app", readOnly: false });
const sets = () => invoke.mock.calls.filter(([c, a]) => c === "session_call" && a.op.op === "setSearchPath").map(([, a]) => [a.sessionId, a.op.schemas]);

describe("schema search path", () => {
  beforeEach(() => {
    cleanup();
    invoke.mockReset();
    invoke.mockImplementation(async (cmd: string, a?: { op: { op: string; schemas?: string[] } }) => {
      if (cmd === "open_session") return info("s2");
      if (a?.op.op === "browse") return [{ name: "public", kind: "schema", leaf: false }, { name: "sales", kind: "schema", leaf: false }];
      if (a?.op.op === "searchPath") return { schemas: ["public"] };
      if (a?.op.op === "setSearchPath") return { schemas: a.op.schemas };
      return undefined;
    });
  });

  it("picking a schema keeps public after it and is re-applied after a reconnect", async () => {
    const client = new SessionClient(info("s1"), "p1", () => {});
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = render(<SchemaPicker client={client} database="app" />);
    });
    const select = v.getByRole("combobox", { name: "Default schema" }) as HTMLSelectElement;
    expect(select.value).toBe("public");
    await act(async () => {
      fireEvent.change(select, { target: { value: "sales" } });
    });
    expect(select.value).toBe("sales");
    expect(sets()).toEqual([["s1", ["sales", "public"]]]);

    await act(async () => {
      await client.reconnect();
    });
    expect(sets()).toEqual([["s1", ["sales", "public"]], ["s2", ["sales", "public"]]]);
  });
});

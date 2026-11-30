// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SessionClient } from "../session";
import { useDraft } from "../useDraft";

const client = () =>
  new SessionClient({ sessionId: "s1", engine: "redis", server: "x", readOnly: false } as never, "p1", () => {});

describe("useDraft", () => {
  it("restores unsaved text after an unmount, per client and key", () => {
    const c = client();
    let set: (v: string) => void = () => {};
    function Box({ k }: { k: string }) {
      const [v, setV] = useDraft(c, k, "init");
      set = setV;
      return <span>{v}</span>;
    }
    const first = render(<Box k="a" />);
    act(() => set("typed"));
    first.unmount();
    expect(render(<Box k="a" />).container.textContent).toBe("typed");
    expect(render(<Box k="b" />).container.textContent).toBe("init");
    expect(client().drafts.size).toBe(0);
  });
});

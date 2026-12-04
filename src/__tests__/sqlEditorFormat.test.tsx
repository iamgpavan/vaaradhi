// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SqlEditor } from "../pg/SqlEditor";

function Harness({ initial, onValue }: { initial: string; onValue: (v: string) => void }) {
  const [value, setValue] = useState(initial);
  return (
    <SqlEditor
      value={value}
      onChange={(v) => {
        setValue(v);
        onValue(v);
      }}
      onRun={() => {}}
      onRunAll={() => {}}
      schema={[]}
      ariaLabel="sql"
    />
  );
}

describe("SqlEditor ⌘⇧F", () => {
  beforeEach(cleanup);

  it("formats only the statement at the cursor", () => {
    const first = "select 1;";
    const second = "select a,b from t where x=1 and y=2";
    const onValue = vi.fn();
    const v = render(<Harness initial={`${first}\n${second}`} onValue={onValue} />);
    const area = v.getByLabelText("sql") as HTMLTextAreaElement;
    const at = first.length + 5;
    area.setSelectionRange(at, at);
    fireEvent.keyDown(area, { key: "F", metaKey: true, shiftKey: true });
    expect(area.value).toBe(`${first}\nSELECT a,\n  b\nFROM t\nWHERE x=1\n  AND y=2`);
  });

  it("formats only the selection when there is one", () => {
    const text = "select a from t; select b from u";
    const v = render(<Harness initial={text} onValue={() => {}} />);
    const area = v.getByLabelText("sql") as HTMLTextAreaElement;
    area.setSelectionRange(text.indexOf("select b"), text.length);
    fireEvent.keyDown(area, { key: "f", metaKey: true, shiftKey: true });
    expect(area.value).toBe("select a from t; SELECT b\nFROM u");
  });

  it("leaves already-formatted text alone", () => {
    const onValue = vi.fn();
    const v = render(<Harness initial={"SELECT a\nFROM t"} onValue={onValue} />);
    const area = v.getByLabelText("sql") as HTMLTextAreaElement;
    area.setSelectionRange(0, 0);
    fireEvent.keyDown(area, { key: "F", metaKey: true, shiftKey: true });
    expect(onValue).not.toHaveBeenCalled();
  });
});

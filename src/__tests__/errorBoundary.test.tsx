// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary } from "../ErrorBoundary";

afterEach(() => cleanup());

describe("ErrorBoundary", () => {
  it("calls onReset before remounting on Reload view", () => {
    let crash = true;
    const Child = () => {
      if (crash) throw new Error("boom");
      return <p>fine</p>;
    };
    const onReset = vi.fn(() => (crash = false));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = render(
      <ErrorBoundary onReset={onReset}>
        <Child />
      </ErrorBoundary>,
    );
    fireEvent.click(r.getByRole("button", { name: /Reload view/ }));
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(r.getByText("fine")).toBeTruthy();
    spy.mockRestore();
  });
});

// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { DocCard } from "../mongo/JsonTree";

const doc = { _id: { $oid: "5f8702f9c1723edc6ce280f0" }, employer_id: 126, fineract_loan_product_id: 14, tags: ["a", "b"] };

describe("Mongo tree view", () => {
  beforeEach(cleanup);

  it("shows each document as a card headed by its _id, with key: value rows", () => {
    const v = render(<DocCard doc={doc} index={0} />);
    const head = v.getByRole("button", { expanded: true });
    expect(head.textContent).toContain('#1ObjectId("5f8702f9c1723edc6ce280f0")');
    expect(head.textContent).toContain("4 fields");
    const rows = [...v.container.querySelectorAll(".jt-row")].map((r) => r.textContent);
    expect(rows).toContain("employer_id: 126");
    expect(rows).toContain("tags [2]");
    fireEvent.click(head);
    expect(v.container.querySelector(".jt")).toBeNull();
  });
});

import { JsonTree } from "../mongo/JsonTree";
describe("JSON stored as text", () => {
  it("opens like an object, marked as text, and copies the original string", async () => {
    const raw = JSON.stringify({ notification_type: "IN_APP", user_id: "508928" });
    const v = render(<JsonTree doc={{ data: raw }} />);
    const rows = [...v.container.querySelectorAll(".jt-row")].map((r) => r.textContent);
    expect(rows[0]).toContain("JSON text");
    expect(rows).toContain('notification_type: "IN_APP"');
    const writeText = (await import("vitest")).vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    fireEvent.click(v.getByRole("button", { name: "Copy data" }));
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith(raw);
  });
});

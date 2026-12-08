import { describe, expect, it } from "vitest";
import {
  focusedListThreadId,
  neighborThreadId,
  setVisibleMailList,
  threadIdAfterRemoval,
} from "./mailListCursor";

describe("mail list cursor", () => {
  it("steps through the visible order, not an unrelated list", () => {
    const visible = ["priya", "jordan", "sam"];
    expect(neighborThreadId(visible, "jordan", 1)).toBe("sam");
    expect(neighborThreadId(visible, "jordan", -1)).toBe("priya");
    expect(neighborThreadId(visible, "sam", 1)).toBe("sam");
    expect(neighborThreadId(visible, null, 1)).toBe("priya");
    expect(neighborThreadId(visible, "missing", -1)).toBe("sam");
  });

  it("advances to the next visible row after a removal", () => {
    const visible = ["priya", "jordan", "sam"];
    expect(threadIdAfterRemoval(visible, "jordan")).toBe("sam");
    expect(threadIdAfterRemoval(visible, "sam")).toBe("jordan");
    expect(threadIdAfterRemoval(visible, "other")).toBeNull();
  });

  it("reads the focused list row only when it is on screen", () => {
    setVisibleMailList(["priya", "jordan"]);
    const row = document.createElement("div");
    row.setAttribute("data-thread-id", "priya");
    const button = document.createElement("button");
    row.appendChild(button);
    document.body.appendChild(row);
    button.focus();
    expect(focusedListThreadId()).toBe("priya");

    const other = document.createElement("div");
    other.setAttribute("data-thread-id", "hidden");
    const otherButton = document.createElement("button");
    other.appendChild(otherButton);
    document.body.appendChild(other);
    otherButton.focus();
    expect(focusedListThreadId()).toBeNull();

    row.remove();
    other.remove();
    setVisibleMailList([]);
  });
});

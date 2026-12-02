import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, act } from "@testing-library/react";
import { AddressInput } from "./AddressInput";

const mockSearchContacts = vi.fn().mockResolvedValue([]);
vi.mock("@/services/db/contacts", () => ({
  hideRecipientSuggestion: vi.fn(),
}));
vi.mock("@/services/db/recipientIndex", () => ({
  searchRecipientSuggestions: (...args: unknown[]) => mockSearchContacts(...args),
  warmRecipientIndex: vi.fn(() => Promise.resolve()),
}));

describe("AddressInput debounce behavior", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockSearchContacts.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("should not search immediately on input change", () => {
    const onChange = vi.fn();
    const { getByRole } = render(
      <AddressInput label="To" addresses={[]} onChange={onChange} />,
    );

    const input = getByRole("textbox", { name: "To" });
    fireEvent.change(input, { target: { value: "jo" } });

    // Should NOT have searched yet (debounce not elapsed)
    expect(mockSearchContacts).not.toHaveBeenCalled();
  });

  it("should search after debounce period", async () => {
    const onChange = vi.fn();
    const { getByRole } = render(
      <AddressInput label="To" addresses={[]} onChange={onChange} />,
    );

    const input = getByRole("textbox", { name: "To" });
    fireEvent.change(input, { target: { value: "jo" } });

    // Advance past 200ms debounce
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(mockSearchContacts).toHaveBeenCalledWith({
      accountId: null,
      query: "jo",
      limit: 8,
      excludeEmails: [],
    });
  });

  it("should not search when input is too short", async () => {
    const onChange = vi.fn();
    const { getByRole } = render(
      <AddressInput label="To" addresses={[]} onChange={onChange} />,
    );

    const input = getByRole("textbox", { name: "To" });
    fireEvent.change(input, { target: { value: "j" } });

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(mockSearchContacts).not.toHaveBeenCalled();
  });

  it("should debounce rapid keystrokes", async () => {
    const onChange = vi.fn();
    const { getByRole } = render(
      <AddressInput label="To" addresses={[]} onChange={onChange} />,
    );

    const input = getByRole("textbox", { name: "To" });

    // Simulate rapid typing — each keystroke resets the debounce
    fireEvent.change(input, { target: { value: "jo" } });
    await vi.advanceTimersByTimeAsync(100);
    fireEvent.change(input, { target: { value: "joh" } });
    await vi.advanceTimersByTimeAsync(100);
    fireEvent.change(input, { target: { value: "john" } });

    // At this point 200ms haven't passed since the last change
    expect(mockSearchContacts).not.toHaveBeenCalled();

    // Now advance past debounce from last keystroke
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(mockSearchContacts).toHaveBeenCalledTimes(1);
    expect(mockSearchContacts).toHaveBeenCalledWith({
      accountId: null,
      query: "john",
      limit: 8,
      excludeEmails: [],
    });
  });
  it("commits on blur without stealing focus from Subject", () => {
    const onChange = vi.fn();
    const { getByRole } = render(<><AddressInput label="To" addresses={[]} onChange={onChange} /><input aria-label="Subject" /></>);
    const recipient = getByRole("textbox", { name: "To" });
    const subject = getByRole("textbox", { name: "Subject" });
    act(() => { recipient.focus(); });
    fireEvent.change(recipient, { target: { value: "person@example.com" } });
    act(() => { subject.focus(); });
    expect(onChange).toHaveBeenCalledWith(["person@example.com"]);
    expect(document.activeElement).toBe(subject);
  });

  it("leaves an invalid recipient editable and announces the error", () => {
    const onChange = vi.fn();
    const { getByRole } = render(<AddressInput label="To" addresses={[]} onChange={onChange} />);
    const recipient = getByRole("textbox", { name: "To" });
    fireEvent.change(recipient, { target: { value: "invalid" } });
    fireEvent.keyDown(recipient, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
    expect(getByRole("alert").textContent).toBe("Enter a valid email address");
    expect(recipient).toHaveValue("invalid");
  });

  it("allows Tab traversal when the recipient field is empty", () => {
    const { getByRole } = render(<AddressInput label="To" addresses={[]} onChange={vi.fn()} />);
    expect(fireEvent.keyDown(getByRole("textbox", { name: "To" }), { key: "Tab" })).toBe(true);
  });

  it("cancels the pending search when Enter commits an address before the debounce fires", async () => {
    mockSearchContacts.mockResolvedValue([{ email: "alex@example.com", displayName: "Alex" }]);
    const onChange = vi.fn();
    const { getByRole, queryByText } = render(<AddressInput label="To" addresses={[]} onChange={onChange} />);
    const input = getByRole("textbox", { name: "To" });
    fireEvent.change(input, { target: { value: "alex@example.com" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith(["alex@example.com"]);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(mockSearchContacts).not.toHaveBeenCalled();
    expect(queryByText("Alex")).toBeNull();
    mockSearchContacts.mockResolvedValue([]);
  });

  it("ignores an in-flight search that resolves after the address was committed", async () => {
    let resolveSearch: (value: unknown) => void = () => {};
    mockSearchContacts.mockImplementationOnce(() => new Promise((resolve) => { resolveSearch = resolve; }));
    const onChange = vi.fn();
    const { getByRole, queryByText } = render(<AddressInput label="To" addresses={[]} onChange={onChange} />);
    const input = getByRole("textbox", { name: "To" });
    fireEvent.change(input, { target: { value: "alex@example.com" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(mockSearchContacts).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => { resolveSearch([{ email: "alex@example.com", displayName: "Alex" }]); });
    expect(queryByText("Alex")).toBeNull();
    expect(input).toHaveValue("");
  });

  it("matches the other compose rows and does not outline an empty recipient field", () => {
    const { container, getByRole } = render(<AddressInput label="To" addresses={[]} onChange={vi.fn()} />);
    const row = container.firstElementChild as HTMLElement;
    expect(row.className).toContain("items-center");
    expect(row.className).not.toMatch(/\bring-|rounded-lg|focus-within:bg-/);
    expect(row.textContent).not.toContain("Forward to");
    expect(getByRole("textbox", { name: "To" })).toHaveAttribute("placeholder", "Add recipients...");
  });

  it("still shows suggestions for a search that is not superseded", async () => {
    mockSearchContacts.mockResolvedValueOnce([{ id: "c1", email: "alex@example.com", display_name: "Alex" }]);
    const { getByRole, queryByText } = render(<AddressInput label="To" addresses={[]} onChange={vi.fn()} />);
    fireEvent.change(getByRole("textbox", { name: "To" }), { target: { value: "al" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(queryByText("Alex")).not.toBeNull();
  });

  it("inserts a tapped suggestion and leaves a typed address alone until it is highlighted", async () => {
    mockSearchContacts.mockResolvedValue([{ email: "alex@example.com", displayName: "Alex" }]);
    const onChange = vi.fn();
    const { getByRole } = render(<AddressInput label="To" addresses={[]} onChange={onChange} />);
    const input = getByRole("textbox", { name: "To" });

    fireEvent.change(input, { target: { value: "alex@other.com" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith(["alex@other.com"]);

    onChange.mockClear();
    fireEvent.change(input, { target: { value: "al" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith(["alex@example.com"]);

    onChange.mockClear();
    fireEvent.change(input, { target: { value: "al" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(onChange).toHaveBeenCalledWith(["alex@example.com"]);

    onChange.mockClear();
    fireEvent.change(input, { target: { value: "al" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    fireEvent.click(getByRole("option", { name: /Alex/ }));
    expect(onChange).toHaveBeenCalledWith(["alex@example.com"]);
  });

  it("scopes suggestions to the mailbox being composed from", async () => {
    const { getByRole } = render(
      <AddressInput label="Cc" addresses={["kept@example.com"]} onChange={vi.fn()} accountId="acc-1" />,
    );
    fireEvent.change(getByRole("textbox", { name: "Cc" }), { target: { value: "am" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(mockSearchContacts).toHaveBeenCalledWith({
      accountId: "acc-1",
      query: "am",
      limit: 8,
      excludeEmails: ["kept@example.com"],
    });
  });

});

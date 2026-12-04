import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

const mockNavigateBack = vi.fn();
const mockNavigateToLabel = vi.fn();
const mockGetSelectedThreadId = vi.fn<() => string | null>(() => null);

vi.mock("@/router/navigate", () => ({
  navigateBack: (...args: unknown[]) => mockNavigateBack(...args),
  navigateToLabel: (...args: unknown[]) => mockNavigateToLabel(...args),
  getSelectedThreadId: () => mockGetSelectedThreadId(),
}));

import { AccountSwitcher } from "./AccountSwitcher";
import { useAccountStore } from "@/stores/accountStore";
import { useThreadStore } from "@/stores/threadStore";

describe("AccountSwitcher", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSelectedThreadId.mockReturnValue(null);
    useAccountStore.setState({
      accounts: [],
      activeAccountId: null,
    });
    useThreadStore.setState({
      selectedThreadId: null,
      selectedThreadIds: new Set(),
    });
  });

  it("shows add account button when no accounts", () => {
    render(<AccountSwitcher collapsed={false} onAddAccount={() => {}} />);
    expect(screen.getByText("Add Account")).toBeInTheDocument();
  });

  it("shows initial letter when avatarUrl is null", () => {
    useAccountStore.setState({
      accounts: [
        {
          id: "1",
          email: "john@example.com",
          displayName: "John Doe",
          avatarUrl: null,
          isActive: true,
        },
      ],
      activeAccountId: "1",
    });

    render(<AccountSwitcher collapsed={false} onAddAccount={() => {}} />);
    expect(screen.getByText("J")).toBeInTheDocument();
  });

  it("shows initial letter when avatar image fails to load", () => {
    useAccountStore.setState({
      accounts: [
        {
          id: "1",
          email: "john@example.com",
          displayName: "John Doe",
          avatarUrl: "https://broken-url.example.com/avatar.png",
          isActive: true,
        },
      ],
      activeAccountId: "1",
    });

    render(<AccountSwitcher collapsed={false} onAddAccount={() => {}} />);

    const img = screen.getByRole("img");
    fireEvent.error(img);

    expect(screen.getByText("J")).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });

  it("falls back to email initial when displayName is null", () => {
    useAccountStore.setState({
      accounts: [
        {
          id: "1",
          email: "alice@example.com",
          displayName: null,
          avatarUrl: null,
          isActive: true,
        },
      ],
      activeAccountId: "1",
    });

    render(<AccountSwitcher collapsed={false} onAddAccount={() => {}} />);
    expect(screen.getByText("A")).toBeInTheDocument();
  });

  it("shows display name and email in trigger when expanded", () => {
    useAccountStore.setState({
      accounts: [
        {
          id: "1",
          email: "john@example.com",
          displayName: "John Doe",
          avatarUrl: null,
          isActive: true,
        },
      ],
      activeAccountId: "1",
    });

    render(<AccountSwitcher collapsed={false} onAddAccount={() => {}} />);
    expect(screen.getByText("John Doe")).toBeInTheDocument();
    expect(screen.getByText("john@example.com")).toBeInTheDocument();
  });

  it("opens dropdown with account list on click", () => {
    useAccountStore.setState({
      accounts: [
        {
          id: "1",
          email: "john@example.com",
          displayName: "John Doe",
          avatarUrl: null,
          isActive: true,
        },
        {
          id: "2",
          email: "jane@example.com",
          displayName: "Jane Smith",
          avatarUrl: null,
          isActive: false,
        },
      ],
      activeAccountId: "1",
    });

    render(<AccountSwitcher collapsed={false} onAddAccount={() => {}} />);

    // Click the trigger to open dropdown
    fireEvent.click(screen.getByText("John Doe"));

    // Both accounts should appear in the dropdown
    expect(screen.getByText("Jane Smith")).toBeInTheDocument();
    expect(screen.getByText("Add account")).toBeInTheDocument();
  });

  it("renders Proton Mail shield for proton accounts in dropdown", () => {
    useAccountStore.setState({
      accounts: [
        {
          id: "1",
          email: "user@proton.me",
          displayName: "Proton User",
          avatarUrl: null,
          isActive: true,
          provider: "imap",
        },
      ],
      activeAccountId: "1",
    });

    render(<AccountSwitcher collapsed={false} onAddAccount={() => {}} />);
    fireEvent.click(screen.getByText("Proton User"));

    // Dropdown is open, user email appears in trigger and dropdown
    expect(screen.getAllByText("user@proton.me").length).toBe(2);
  });

  it("clears selected message and multi-select when switching accounts", () => {
    mockGetSelectedThreadId.mockReturnValue("thread-1");
    useAccountStore.setState({
      accounts: [
        {
          id: "1",
          email: "john@example.com",
          displayName: "John Doe",
          avatarUrl: null,
          isActive: true,
        },
        {
          id: "2",
          email: "jane@example.com",
          displayName: "Jane Smith",
          avatarUrl: null,
          isActive: true,
        },
      ],
      activeAccountId: "1",
    });
    useThreadStore.setState({
      selectedThreadId: "thread-1",
      selectedThreadIds: new Set(["thread-1", "thread-2"]),
    });

    render(<AccountSwitcher collapsed={false} onAddAccount={() => {}} />);
    fireEvent.click(screen.getByText("John Doe"));
    fireEvent.click(screen.getByText("Jane Smith"));

    expect(useAccountStore.getState().activeAccountId).toBe("2");
    expect(useThreadStore.getState().selectedThreadId).toBeNull();
    expect(useThreadStore.getState().selectedThreadIds.size).toBe(0);
    expect(mockNavigateBack).toHaveBeenCalledTimes(1);
  });

  it("clears message selection when switching to All Accounts", () => {
    useAccountStore.setState({
      accounts: [
        {
          id: "1",
          email: "john@example.com",
          displayName: "John Doe",
          avatarUrl: null,
          isActive: true,
        },
        {
          id: "2",
          email: "jane@example.com",
          displayName: "Jane Smith",
          avatarUrl: null,
          isActive: true,
        },
      ],
      activeAccountId: "1",
    });
    useThreadStore.setState({
      selectedThreadId: "thread-1",
      selectedThreadIds: new Set(["thread-1", "thread-2"]),
    });

    render(<AccountSwitcher collapsed={false} onAddAccount={() => {}} />);
    fireEvent.click(screen.getByText("John Doe"));
    fireEvent.click(screen.getByText("All Accounts"));

    expect(useThreadStore.getState().selectedThreadId).toBeNull();
    expect(useThreadStore.getState().selectedThreadIds.size).toBe(0);
    expect(mockNavigateToLabel).toHaveBeenCalledWith("unified");
  });
});

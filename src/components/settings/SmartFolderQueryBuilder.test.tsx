import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { useState } from "react";
import {
  SmartFolderQueryBuilder,
  SmartFolderQueryChips,
} from "./SmartFolderQueryBuilder";

function ControlledBuilder({
  initial = "",
  availableLabels = [],
  onQueryChange,
}: {
  initial?: string;
  availableLabels?: string[];
  onQueryChange?: (q: string) => void;
}) {
  const [query, setQuery] = useState(initial);
  return (
    <SmartFolderQueryBuilder
      value={query}
      availableLabels={availableLabels}
      onChange={(next) => {
        setQuery(next);
        onQueryChange?.(next);
      }}
    />
  );
}

describe("SmartFolderQueryBuilder", () => {
  it("renders quick starter chips when query is empty and builds query on click", () => {
    const onQueryChange = vi.fn();
    render(<ControlledBuilder onQueryChange={onQueryChange} />);

    fireEvent.click(screen.getByRole("button", { name: "Unread" }));
    expect(onQueryChange).toHaveBeenLastCalledWith("is:unread");
    expect(screen.getByTestId("smart-folder-query-preview")).toHaveTextContent("is:unread");

    fireEvent.click(screen.getByRole("button", { name: "Add condition" }));
    const senderInput = screen.getByLabelText("Sender");
    fireEvent.change(senderInput, { target: { value: "boss@example.com" } });

    expect(onQueryChange).toHaveBeenLastCalledWith("is:unread from:boss@example.com");
  });

  it("parses an existing smart folder query into editable visual rows", () => {
    render(<ControlledBuilder initial="is:starred after:__LAST_7_DAYS__" />);

    expect(screen.getByLabelText("Status value")).toHaveValue("starred");
    expect(screen.getByLabelText("Date preset")).toHaveValue("__LAST_7_DAYS__");

    // Remove the first condition
    const removeButtons = screen.getAllByRole("button", { name: "Remove condition" });
    fireEvent.click(removeButtons[0]!);

    expect(screen.getByTestId("smart-folder-query-preview")).toHaveTextContent(
      "after:__LAST_7_DAYS__",
    );
  });

  it("switches between Visual and Raw mode bidirectionally", () => {
    render(<ControlledBuilder initial="is:unread" />);

    fireEvent.click(screen.getByRole("tab", { name: "Raw" }));
    const rawInput = screen.getByLabelText("Raw search query");
    expect(rawInput).toHaveValue("is:unread");

    fireEvent.change(rawInput, { target: { value: "from:alice has:attachment" } });
    fireEvent.click(screen.getByRole("tab", { name: "Visual" }));

    expect(screen.getByLabelText("Sender")).toHaveValue("alice");
    expect(screen.getByText("Has attachment")).toBeInTheDocument();
  });

  it("shows label dropdown when account labels are provided", () => {
    render(
      <ControlledBuilder
        initial="label:Receipts"
        availableLabels={["Receipts", "Work"]}
      />,
    );

    const select = screen.getByLabelText("Label name");
    expect(select.tagName).toBe("SELECT");
    expect(select).toHaveValue("Receipts");
  });
});

describe("SmartFolderQueryChips", () => {
  it("renders readable chips for a query string", () => {
    render(<SmartFolderQueryChips query="is:starred after:__LAST_7_DAYS__" />);
    expect(screen.getByText("Is:")).toBeInTheDocument();
    expect(screen.getByText("Starred")).toBeInTheDocument();
    expect(screen.getByText("After:")).toBeInTheDocument();
    expect(screen.getByText("Last 7 days")).toBeInTheDocument();
  });
});

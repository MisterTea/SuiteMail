import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HtmlSourceModal } from "./HtmlSourceModal";
import { DEFAULT_MESSAGE_ACTION_LAYOUT, parseMessageActionLayout } from "@/constants/messageActions";
import type { DbMessage } from "@/services/db/messages";

function makeMessage(overrides: Partial<DbMessage> = {}): DbMessage {
  return {
    id: "msg-1",
    account_id: "acc-1",
    thread_id: "thread-1",
    from_address: "alice@example.com",
    from_name: "Alice",
    to_addresses: "bob@example.com",
    cc_addresses: null,
    bcc_addresses: null,
    reply_to: null,
    subject: "Test",
    snippet: "Hello",
    body_html: "<div style=\"width:600px\"><p>Hello</p></div>",
    body_text: "Hello",
    date: 1700000000000,
    is_read: 1,
    is_starred: 0,
    is_draft: 0,
    has_attachments: 0,
    message_id_header: null,
    in_reply_to: null,
    references_header: null,
    list_unsubscribe: null,
    list_unsubscribe_post: null,
    auth_results: null,
    size_estimate: 100,
    ...overrides,
  };
}

describe("HtmlSourceModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("places htmlSource in the More menu by default and for saved layouts", () => {
    expect(DEFAULT_MESSAGE_ACTION_LAYOUT.more).toContain("htmlSource");
    const parsed = parseMessageActionLayout(JSON.stringify({
      topBar: ["archive", "replyAll", "forward", "star", "reply"],
      more: ["translate", "metadata"],
    }));
    expect(parsed.more).toContain("htmlSource");
  });

  it("displays the latest message HTML source and copies it to clipboard", async () => {
    const html = "<table width=\"640\"><tr><td>Hi</td></tr></table>";
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText: writeTextMock } });

    render(<HtmlSourceModal messages={[makeMessage({ body_html: html })]} onClose={vi.fn()} />);

    expect(document.querySelector("pre")?.textContent).toBe(html);
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));

    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith(html);
      expect(screen.getByText("Copied")).toBeInTheDocument();
    });
  });

  it("lets the user switch between messages in a multi-message thread", () => {
    const first = makeMessage({ id: "msg-1", from_name: "First", body_html: "<p>First HTML</p>" });
    const second = makeMessage({ id: "msg-2", from_name: "Second", body_html: "<p>Second HTML</p>" });

    render(<HtmlSourceModal messages={[first, second]} onClose={vi.fn()} />);

    expect(document.querySelector("pre")?.textContent).toBe("<p>Second HTML</p>");

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "msg-1" } });
    expect(document.querySelector("pre")?.textContent).toBe("<p>First HTML</p>");
  });

  it("shows a plain-text notice and hides Copy when the message has no HTML body", () => {
    render(<HtmlSourceModal messages={[makeMessage({ body_html: null })]} onClose={vi.fn()} />);

    expect(screen.getByText("This message has no HTML body (plain text only).")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();
  });
});

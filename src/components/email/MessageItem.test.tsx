import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";
import { createRef } from "react";
import { MessageItem } from "./MessageItem";
import type { DbMessage } from "@/services/db/messages";
import { useAccountStore } from "@/stores/accountStore";
import { useToastStore } from "@/stores/toastStore";
import { LONG_PRESS_DURATION_MS } from "@/hooks/useLongPressCopy";

const { detectInvite, turnOffEmailReminders, getAttachmentsForMessage } = vi.hoisted(() => ({
  detectInvite: vi.fn(() => null as unknown),
  turnOffEmailReminders: vi.fn(),
  getAttachmentsForMessage: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/services/calendar/inviteDetector", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/calendar/inviteDetector")>();
  return { ...actual, detectInviteFromMessage: detectInvite };
});
vi.mock("@/services/calendar/googleCalendarProvider", () => ({
  GoogleCalendarProvider: class {
    turnOffEmailReminders = turnOffEmailReminders;
  },
}));
vi.mock("./CalendarInviteBanner", () => ({ CalendarInviteBanner: () => <div data-testid="calendar-invite" /> }));
vi.mock("./CalendarSuggestions", () => ({ CalendarSuggestions: () => <div data-testid="calendar-suggestions" /> }));

vi.mock("./EmailRenderer", () => ({
  EmailRenderer: () => <div data-testid="email-renderer" />,
}));

vi.mock("./InlineAttachmentPreview", () => ({
  InlineAttachmentPreview: () => null,
}));

vi.mock("./AttachmentList", () => ({
  AttachmentList: () => null,
  getAttachmentsForMessage,
}));

vi.mock("./AuthBadge", () => ({
  AuthBadge: () => null,
}));

vi.mock("./AuthWarningBanner", () => ({
  AuthWarningBanner: () => null,
}));

function makeMessage(overrides: Partial<DbMessage> = {}): DbMessage {
  return {
    id: "m1",
    account_id: "a1",
    thread_id: "t1",
    from_address: "bob@example.com",
    from_name: "Bob",
    to_addresses: "alice@example.com",
    cc_addresses: null,
    bcc_addresses: null,
    reply_to: null,
    subject: "Test subject",
    snippet: "Test snippet",
    date: Date.now(),
    is_read: 0,
    is_starred: 0,
    body_html: "<p>Hello</p>",
    body_text: "Hello",
    body_cached: 1,
    raw_size: 100,
    internal_date: null,
    list_unsubscribe: null,
    list_unsubscribe_post: null,
    auth_results: null,
    message_id_header: null,
    references_header: null,
    in_reply_to_header: null,
    ...overrides,
  };
}

describe("MessageItem", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    detectInvite.mockReturnValue(null);
    getAttachmentsForMessage.mockResolvedValue([]);
    useAccountStore.setState({ accounts: [] });
  });

  it("mounts AI calendar suggestions only when the email body is opened", async () => {
    const message = makeMessage();
    const { rerender } = render(<MessageItem message={message} isLast={false} blockImages={false} />);
    expect(screen.queryByTestId("calendar-suggestions")).not.toBeInTheDocument();
    await act(async () => rerender(<MessageItem message={message} isLast={false} focused blockImages={false} />));
    expect(screen.getByTestId("calendar-suggestions")).toBeInTheDocument();
  });

  it("preserves the RSVP banner and suppresses AI suggestions for actual invitations", async () => {
    detectInvite.mockReturnValue({ uid: "invite" });
    await act(async () => render(<MessageItem message={makeMessage()} isLast blockImages={false} />));
    expect(screen.getByTestId("calendar-invite")).toBeInTheDocument();
    expect(screen.queryByTestId("calendar-suggestions")).not.toBeInTheDocument();
  });

  it("suppresses AI calendar suggestions when the message has an .ics attachment", async () => {
    getAttachmentsForMessage.mockResolvedValue([
      {
        id: "att-ics",
        message_id: "m1",
        account_id: "a1",
        filename: "event.ics",
        mime_type: "text/calendar",
        size: 512,
        gmail_attachment_id: "g1",
        content_id: null,
        is_inline: 0,
        local_path: null,
      },
    ]);
    await act(async () => render(<MessageItem message={makeMessage()} isLast blockImages={false} />));
    expect(screen.queryByTestId("calendar-suggestions")).not.toBeInTheDocument();
  });

  it("replaces the event creation suggestion with the reminder action", async () => {
    useAccountStore.setState({ accounts: [{
      id: "a1", email: "alice@gmail.com", displayName: null, avatarUrl: null, isActive: true, provider: "gmail_api",
    }] });
    turnOffEmailReminders.mockResolvedValue({ isSeries: true });
    const eid = btoa("series_20261124T003000Z alice@m");
    const otherEid = btoa("different alice@m");
    const message = makeMessage({
      from_address: "calendar-notification@google.com",
      subject: "Notification: Brady-TKD @ Mon Nov 23, 2026 6:30pm - 7:30pm (CST)",
      body_html: `<p>You have an upcoming event</p>
        <a href="https://calendar.google.com/calendar/event?eid=${otherEid}">Another event</a>
        <a href="https://calendar.google.com/calendar/event?action=VIEW&amp;eid=${eid}">View all event details</a>`,
    });

    await act(async () => render(<MessageItem message={message} isLast blockImages={false} />));
    expect(screen.queryByTestId("calendar-suggestions")).not.toBeInTheDocument();
    expect(turnOffEmailReminders).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Turn off email reminders" }));
    expect(await screen.findByText("Email reminders are off for this series.")).toBeInTheDocument();
    expect(turnOffEmailReminders).toHaveBeenCalledExactlyOnceWith("alice@gmail.com", "series_20261124T003000Z");
  });

  it("suppresses event creation for a calendar reminder without a usable event link", async () => {
    const message = makeMessage({
      from_address: "calendar-notification@google.com",
      subject: "Notification: Brady-TKD",
      body_html: '<a href="https://calendar.google.com.example.com/calendar/event?eid=bad">View all event details</a>',
    });
    await act(async () => render(<MessageItem message={message} isLast blockImages={false} />));
    expect(screen.getByText("Calendar reminder")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /email reminders/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId("calendar-suggestions")).not.toBeInTheDocument();
  });

  it("renders sender name", () => {
    render(<MessageItem message={makeMessage()} isLast={true} blockImages={false} />);
    expect(screen.getByText("Bob")).toBeInTheDocument();
  });

  it("places meta row and recipients below the avatar/sender row so they use full width", () => {
    const { container } = render(
      <MessageItem
        message={makeMessage({
          to_addresses: "alice@example.com",
          cc_addresses: "carol@example.com",
        })}
        isLast={true}
        blockImages={false}
      />,
    );
    const senderRow = container.querySelector("[data-message-sender-row]")!;
    const metaRow = container.querySelector("[data-message-meta-row]")!;
    const recipients = container.querySelector("[data-message-recipients]")!;

    expect(senderRow).toBeInTheDocument();
    expect(metaRow).toBeInTheDocument();
    expect(recipients).toBeInTheDocument();
    expect(senderRow.contains(metaRow)).toBe(false);
    expect(senderRow.contains(recipients)).toBe(false);
    expect(metaRow.parentElement).toBe(recipients.parentElement);
    expect(metaRow.parentElement).toBe(senderRow.parentElement?.parentElement);
  });

  it("applies red background when isSpam is true", () => {
    const { container } = render(
      <MessageItem message={makeMessage()} isLast={true} blockImages={false} isSpam={true} />,
    );
    const wrapper = container.firstElementChild!;
    expect(wrapper.className).toContain("bg-red-500/8");
  });

  it("does not apply red background when isSpam is false", () => {
    const { container } = render(
      <MessageItem message={makeMessage()} isLast={true} blockImages={false} isSpam={false} />,
    );
    const wrapper = container.firstElementChild!;
    expect(wrapper.className).not.toContain("bg-red-500");
  });

  it("does not apply red background when isSpam is undefined", () => {
    const { container } = render(
      <MessageItem message={makeMessage()} isLast={true} blockImages={false} />,
    );
    const wrapper = container.firstElementChild!;
    expect(wrapper.className).not.toContain("bg-red-500");
  });

  it("applies focus ring when focused prop is true", () => {
    const { container } = render(
      <MessageItem message={makeMessage()} isLast={false} blockImages={false} focused={true} />,
    );
    const wrapper = container.firstElementChild!;
    expect(wrapper.className).toContain("ring-accent/50");
  });

  it("does not apply focus ring when focused is false", () => {
    const { container } = render(
      <MessageItem message={makeMessage()} isLast={false} blockImages={false} focused={false} />,
    );
    const wrapper = container.firstElementChild!;
    expect(wrapper.className).not.toContain("ring-accent/50");
  });

  it("auto-expands when focused becomes true", () => {
    // Render collapsed (isLast=false, not focused)
    const { container, rerender } = render(
      <MessageItem message={makeMessage()} isLast={false} blockImages={false} focused={false} />,
    );
    // Should be collapsed — no email renderer visible
    expect(container.querySelector("[data-testid='email-renderer']")).toBeNull();

    // Now set focused=true
    rerender(
      <MessageItem message={makeMessage()} isLast={false} blockImages={false} focused={true} />,
    );
    // Should now be expanded — email renderer visible
    expect(container.querySelector("[data-testid='email-renderer']")).toBeInTheDocument();
  });

  it("forwards ref to outer div", () => {
    const ref = createRef<HTMLDivElement>();
    render(
      <MessageItem ref={ref} message={makeMessage()} isLast={true} blockImages={false} />,
    );
    expect(ref.current).toBeInstanceOf(HTMLDivElement);
  });

  describe("mobile tap-and-hold copy email address", () => {
    let writeTextMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      vi.useFakeTimers();
      writeTextMock = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: writeTextMock },
        configurable: true,
      });
      useToastStore.getState().dismissToast();
    });

    afterEach(() => {
      useToastStore.getState().dismissToast();
      vi.useRealTimers();
    });

    async function longPress(el: Element) {
      fireEvent.touchStart(el, { touches: [{ clientX: 50, clientY: 50 }] });
      await act(async () => {
        vi.advanceTimersByTime(LONG_PRESS_DURATION_MS);
        await Promise.resolve();
      });
    }

    it("copies email address and shows toast on tap-and-hold for from, to, cc, and bcc", async () => {
      const message = makeMessage({
        from_name: "William Baxter",
        from_address: "web@superscript.com",
        to_addresses: "Code Talk <codetalk@superscript.com>, Second <second@example.com>",
        cc_addresses: "Carol <carol@example.com>",
        bcc_addresses: "secret@example.com",
      });
      const { container } = render(
        <MessageItem message={message} isLast={true} blockImages={false} />,
      );

      // From address
      const fromEl = container.querySelector('[data-copy-email="web@superscript.com"]')!;
      expect(fromEl).toBeInTheDocument();
      await longPress(fromEl);
      expect(writeTextMock).toHaveBeenLastCalledWith("web@superscript.com");
      expect(useToastStore.getState().currentToast?.message).toBe("copied web@superscript.com");
      fireEvent.touchEnd(fromEl);

      // To address (individual pill extracted from Name <email>)
      const toEl = screen.getByText("Code Talk <codetalk@superscript.com>");
      await longPress(toEl);
      expect(writeTextMock).toHaveBeenLastCalledWith("codetalk@superscript.com");
      expect(useToastStore.getState().currentToast?.message).toBe("copied codetalk@superscript.com");
      fireEvent.touchEnd(toEl);

      // Second To address
      const toSecondEl = screen.getByText("Second <second@example.com>");
      await longPress(toSecondEl);
      expect(writeTextMock).toHaveBeenLastCalledWith("second@example.com");
      expect(useToastStore.getState().currentToast?.message).toBe("copied second@example.com");
      fireEvent.touchEnd(toSecondEl);

      // Cc address
      const ccEl = screen.getByText("Carol <carol@example.com>");
      await longPress(ccEl);
      expect(writeTextMock).toHaveBeenLastCalledWith("carol@example.com");
      expect(useToastStore.getState().currentToast?.message).toBe("copied carol@example.com");
      fireEvent.touchEnd(ccEl);

      // Bcc address
      const bccEl = screen.getByText("secret@example.com");
      await longPress(bccEl);
      expect(writeTextMock).toHaveBeenLastCalledWith("secret@example.com");
      expect(useToastStore.getState().currentToast?.message).toBe("copied secret@example.com");
      fireEvent.touchEnd(bccEl);
    });

    it("suppresses message context menu and avoids collapsing the message after tap-and-hold", async () => {
      const onContextMenu = vi.fn();
      const message = makeMessage({
        to_addresses: "Code Talk <codetalk@superscript.com>",
      });
      render(
        <MessageItem message={message} isLast={true} blockImages={false} onContextMenu={onContextMenu} />,
      );

      const toEl = screen.getByText("Code Talk <codetalk@superscript.com>");
      await longPress(toEl);

      // Android WebView fires contextmenu during long-press; it must not open the message menu
      fireEvent.contextMenu(toEl);
      expect(onContextMenu).not.toHaveBeenCalled();

      // Releasing finger and synthetic click must not collapse the expanded message
      fireEvent.touchEnd(toEl);
      fireEvent.click(toEl);
      expect(screen.getByTestId("email-renderer")).toBeInTheDocument();
    });

    it("cancels long-press on short tap or scroll movement", async () => {
      const message = makeMessage({
        to_addresses: "alice@example.com",
      });
      render(<MessageItem message={message} isLast={true} blockImages={false} />);
      const toEl = screen.getByText("alice@example.com");

      // Scroll movement > 10px cancels copy
      fireEvent.touchStart(toEl, { touches: [{ clientX: 50, clientY: 50 }] });
      fireEvent.touchMove(toEl, { touches: [{ clientX: 50, clientY: 75 }] });
      await act(async () => {
        vi.advanceTimersByTime(LONG_PRESS_DURATION_MS);
        await Promise.resolve();
      });
      expect(writeTextMock).not.toHaveBeenCalled();
      expect(useToastStore.getState().currentToast).toBeNull();
      fireEvent.touchEnd(toEl);

      // Short tap does not copy and still collapses the message
      fireEvent.touchStart(toEl, { touches: [{ clientX: 50, clientY: 50 }] });
      await act(async () => {
        vi.advanceTimersByTime(100);
        await Promise.resolve();
      });
      fireEvent.touchEnd(toEl);
      fireEvent.click(toEl);
      expect(writeTextMock).not.toHaveBeenCalled();
      expect(screen.queryByTestId("email-renderer")).toBeNull();
    });

    it("preserves desktop right-click context menu on email addresses", () => {
      const onContextMenu = vi.fn();
      const message = makeMessage({
        to_addresses: "alice@example.com",
      });
      render(
        <MessageItem message={message} isLast={true} blockImages={false} onContextMenu={onContextMenu} />,
      );

      const toEl = screen.getByText("alice@example.com");
      fireEvent.contextMenu(toEl);
      expect(onContextMenu).toHaveBeenCalledTimes(1);
    });
  });
});

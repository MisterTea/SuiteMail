import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { AttachmentList } from "./AttachmentList";
import type { DbAttachment } from "@/services/db/attachments";
import { useToastStore } from "@/stores/toastStore";

vi.mock("@/services/email/providerFactory", () => ({
  getEmailProvider: vi.fn(),
}));

vi.mock("@/services/calendar/providerFactory", () => ({
  hasCalendarSupport: vi.fn().mockResolvedValue(false),
}));

vi.mock("@/services/calendar/icsImport", async () => {
  const actual = await vi.importActual<typeof import("@/services/calendar/icsImport")>("@/services/calendar/icsImport");
  return { ...actual, addIcsEventsToAccount: vi.fn(), setImportedEventResponse: vi.fn() };
});

vi.mock("@/services/db/attachments", () => ({
  getAttachmentsForMessage: vi.fn(),
}));

vi.mock("@/platform", () => ({
  platformSaveFile: vi.fn().mockResolvedValue(true),
}));

import { getEmailProvider } from "@/services/email/providerFactory";
import { platformSaveFile } from "@/platform";
import { hasCalendarSupport } from "@/services/calendar/providerFactory";
import { addIcsEventsToAccount, setImportedEventResponse, type ImportedCalendarEvent } from "@/services/calendar/icsImport";

const makeAttachment = (overrides: Partial<DbAttachment> = {}): DbAttachment => ({
  id: "att-1",
  message_id: "msg-1",
  account_id: "acc-1",
  filename: "photo.png",
  mime_type: "image/png",
  size: 1024,
  gmail_attachment_id: "gmail-att-1",
  content_id: null,
  is_inline: 0,
  local_path: null,
  ...overrides,
});

describe("AttachmentList", () => {
  const mockFetchAttachment = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getEmailProvider).mockResolvedValue({
      fetchAttachment: mockFetchAttachment,
    } as never);
  });

  it("renders nothing when no file attachments", () => {
    const { container } = render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[]}
      />,
    );

    expect(container.innerHTML).toBe("");
  });

  it("renders nothing when all attachments are true inline (no filename)", () => {
    const { container } = render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment({ is_inline: 1, filename: null })]}
      />,
    );

    expect(container.innerHTML).toBe("");
  });

  it("shows attachment with is_inline flag if it has a filename", () => {
    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment({ is_inline: 1, filename: "report.pdf", mime_type: "application/pdf" })]}
      />,
    );

    expect(screen.getByText("report.pdf")).toBeInTheDocument();
  });

  it("renders attachment count and names", () => {
    const attachments = [
      makeAttachment({ id: "att-1", gmail_attachment_id: "gid-1", filename: "photo.png" }),
      makeAttachment({ id: "att-2", gmail_attachment_id: "gid-2", filename: "doc.pdf", mime_type: "application/pdf" }),
    ];

    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={attachments}
      />,
    );

    expect(screen.getByText("2 attachments")).toBeInTheDocument();
    expect(screen.getByText("photo.png")).toBeInTheDocument();
    expect(screen.getByText("doc.pdf")).toBeInTheDocument();
  });

  it("renders file size for attachments", () => {
    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment({ size: 2048 })]}
      />,
    );

    expect(screen.getByText("2.0 KB")).toBeInTheDocument();
  });

  it("opens preview modal when clicking an attachment", async () => {
    // Return a small base64-encoded PNG (1x1 pixel)
    mockFetchAttachment.mockResolvedValue({
      data: btoa("fake-image-data"),
      size: 15,
    });

    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment()]}
      />,
    );

    fireEvent.click(screen.getByText("photo.png"));

    await waitFor(() => {
      expect(getEmailProvider).toHaveBeenCalledWith("acc-1");
      expect(mockFetchAttachment).toHaveBeenCalledWith("msg-1", "gmail-att-1");
    });
  });

  it("uses getEmailProvider instead of getGmailClient for preview", async () => {
    mockFetchAttachment.mockResolvedValue({
      data: btoa("test-data"),
      size: 9,
    });

    render(
      <AttachmentList
        accountId="imap-acc"
        messageId="imap-msg-1"
        attachments={[makeAttachment({
          account_id: "imap-acc",
          message_id: "imap-msg-1",
          gmail_attachment_id: "part-1.2",
        })]}
      />,
    );

    fireEvent.click(screen.getByText("photo.png"));

    await waitFor(() => {
      expect(getEmailProvider).toHaveBeenCalledWith("imap-acc");
      expect(mockFetchAttachment).toHaveBeenCalledWith("imap-msg-1", "part-1.2");
    });
  });

  it("handles download via provider abstraction", async () => {
    mockFetchAttachment.mockResolvedValue({
      data: btoa("file-content"),
      size: 12,
    });
    vi.mocked(platformSaveFile).mockResolvedValue(true);

    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment()]}
      />,
    );

    // Open the preview modal first
    fireEvent.click(screen.getByText("photo.png"));

    // Wait for preview to load, then click download
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Download" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Download" }));

    await waitFor(() => {
      expect(platformSaveFile).toHaveBeenCalled();
    });
  });

  it("hides attachments whose CID is referenced in the HTML body", () => {
    const referencedCids = new Set(["img001@example.com"]);
    const { container } = render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment({ content_id: "img001@example.com", filename: "photo.png", mime_type: "image/png" })]}
        referencedCids={referencedCids}
      />,
    );

    expect(container.innerHTML).toBe("");
  });

  it("shows attachments with content_id when not referenced in HTML body", () => {
    const referencedCids = new Set<string>();
    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment({ content_id: "img001@example.com", filename: "photo.png", mime_type: "image/png" })]}
        referencedCids={referencedCids}
      />,
    );

    expect(screen.getByText("photo.png")).toBeInTheDocument();
  });

  it("shows non-image CID attachments with real filename when not referenced", () => {
    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment({ content_id: "part1@example.com", mime_type: "application/pdf", filename: "report.pdf" })]}
      />,
    );

    expect(screen.getByText("report.pdf")).toBeInTheDocument();
  });

  it("deduplicates attachments by filename+size (different gmail_attachment_id)", () => {
    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[
          makeAttachment({ id: "att-1", gmail_attachment_id: "gid-1", filename: "photo.png", size: 1024 }),
          makeAttachment({ id: "att-2", gmail_attachment_id: "gid-2", filename: "photo.png", size: 1024 }),
        ]}
      />,
    );

    expect(screen.getByText("1 attachment")).toBeInTheDocument();
  });

  it("does not dedup attachments with different filenames", () => {
    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[
          makeAttachment({ id: "att-1", gmail_attachment_id: "gid-1", filename: "photo.png", size: 1024 }),
          makeAttachment({ id: "att-2", gmail_attachment_id: "gid-2", filename: "photo2.png", size: 1024 }),
        ]}
      />,
    );

    expect(screen.getByText("2 attachments")).toBeInTheDocument();
  });

  it("shows error state when preview fetch fails", async () => {
    mockFetchAttachment.mockRejectedValue(new Error("Network error"));

    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment()]}
      />,
    );

    fireEvent.click(screen.getByText("photo.png"));

    await waitFor(() => {
      expect(screen.getByText("Failed to load preview")).toBeInTheDocument();
    });
  });

  it("normalizes URL-safe base64 from Gmail API", async () => {
    // Standard base64 "Hello+World/" becomes URL-safe "Hello-World_" in Gmail API
    // The component should normalize - to + and _ to / before atob()
    const standardBase64 = btoa("Hello World!");
    // Convert to URL-safe base64 (replace + with - and / with _)
    const urlSafeBase64 = standardBase64.replace(/\+/g, "-").replace(/\//g, "_");
    mockFetchAttachment.mockResolvedValue({
      data: urlSafeBase64,
      size: 12,
    });

    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment()]}
      />,
    );

    fireEvent.click(screen.getByText("photo.png"));

    // Should not throw — the component normalizes - to + and _ to /
    await waitFor(() => {
      expect(mockFetchAttachment).toHaveBeenCalled();
    });
  });

  it("shows Add to calendar for an .ics attachment when the account has a calendar", async () => {
    vi.mocked(hasCalendarSupport).mockResolvedValue(true);
    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment({ filename: "appointment.ics", mime_type: "text/calendar", size: 460 })]}
      />,
    );

    expect(await screen.findByRole("button", { name: "Add appointment.ics to calendar" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download appointment.ics" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview appointment.ics" })).toBeVisible();
  });

  it("previews an .ics file as an event instead of calendar source", async () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:appt-1",
      "SUMMARY:Dental",
      "DTSTART:20261215T170000Z",
      "DTEND:20261215T180000Z",
      "LOCATION:Clinic",
      "ORGANIZER:mailto:dr@example.com",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    mockFetchAttachment.mockResolvedValue({ data: btoa(ics), size: ics.length });
    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment({ filename: "appointment.ics", mime_type: "text/calendar" })]}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Preview appointment.ics" }));
    expect(await screen.findByRole("heading", { name: "Dental" })).toBeInTheDocument();
    expect(screen.getByText(/Clinic/)).toBeInTheDocument();
    expect(screen.getByText(/dr@example.com/)).toBeInTheDocument();
    expect(screen.queryByText(/BEGIN:VCALENDAR/)).not.toBeInTheDocument();
  });

  it("shows Add to calendar for a text/calendar attachment without an .ics name", async () => {
    vi.mocked(hasCalendarSupport).mockResolvedValue(true);
    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment({ filename: "invite.bin", mime_type: "text/calendar; charset=utf-8" })]}
      />,
    );

    expect(await screen.findByRole("button", { name: "Add invite.bin to calendar" })).toBeInTheDocument();
  });

  it("does not show Add to calendar for other files", () => {
    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment()]}
      />,
    );

    expect(screen.queryByRole("button", { name: /calendar/i })).not.toBeInTheDocument();
  });

  it("explains why Add to calendar is unavailable", async () => {
    vi.mocked(hasCalendarSupport).mockResolvedValue(false);
    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment({ filename: "appointment.ics", mime_type: "application/ics" })]}
      />,
    );

    const button = await screen.findByRole("button", { name: /Add to calendar unavailable/i });
    expect(screen.getByText(/doesn’t have a calendar connected/i)).toBeVisible();
    fireEvent.click(button);
    expect(useToastStore.getState().currentToast?.message).toMatch(/doesn’t have a calendar/);
    expect(addIcsEventsToAccount).not.toHaveBeenCalled();
    useToastStore.getState().dismissToast();
  });

  it("adds the calendar file and confirms it", async () => {
    vi.mocked(hasCalendarSupport).mockResolvedValue(true);
    const ics = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:appt-1\r\nSUMMARY:Dental\r\nDTSTART:20261215T170000Z\r\nDTEND:20261215T180000Z\r\nEND:VEVENT\r\nEND:VCALENDAR";
    mockFetchAttachment.mockResolvedValue({ data: btoa(ics), size: ics.length });
    vi.mocked(addIcsEventsToAccount).mockResolvedValue({ added: 1, skipped: 0, summaries: ["Dental"], created: [] });

    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment({ filename: "appointment.ics", mime_type: "text/calendar" })]}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Add appointment.ics to calendar" }));

    await waitFor(() => {
      expect(addIcsEventsToAccount).toHaveBeenCalledWith("acc-1", expect.stringContaining("SUMMARY:Dental"));
    });
    expect(useToastStore.getState().currentToast?.message).toBe("Added “Dental” to your calendar.");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    useToastStore.getState().dismissToast();
  });

  it("asks Yes, No, or Maybe after creating an event and leaves it unchanged when dismissed", async () => {
    vi.mocked(hasCalendarSupport).mockResolvedValue(true);
    mockFetchAttachment.mockResolvedValue({ data: btoa("BEGIN:VCALENDAR"), size: 10 });
    const created: ImportedCalendarEvent = {
      calendarId: "local", calendarRemoteId: "primary", remoteEventId: "remote-1", etag: null,
      uid: "appt-1", summary: "Dental appointment", organizerEmail: "clinic@example.com",
      startTime: 1, endTime: 2, isAllDay: false, accountEmail: "me@example.com", accountDisplayName: "Me",
    };
    vi.mocked(addIcsEventsToAccount).mockResolvedValue({ added: 1, skipped: 0, summaries: ["Dental appointment"], created: [created] });

    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment({ filename: "appointment.ics", mime_type: "text/calendar" })]}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Add appointment.ics to calendar" }));
    expect(await screen.findByRole("dialog", { name: "Are you going?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(setImportedEventResponse).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("saves Yes and toasts when the response fails", async () => {
    vi.mocked(hasCalendarSupport).mockResolvedValue(true);
    mockFetchAttachment.mockResolvedValue({ data: btoa("BEGIN:VCALENDAR"), size: 10 });
    const created: ImportedCalendarEvent = {
      calendarId: "local", calendarRemoteId: "primary", remoteEventId: "remote-1", etag: null,
      uid: "appt-1", summary: "Dental appointment", organizerEmail: null,
      startTime: 1, endTime: 2, isAllDay: false, accountEmail: "me@example.com", accountDisplayName: null,
    };
    vi.mocked(addIcsEventsToAccount).mockResolvedValue({ added: 1, skipped: 0, summaries: ["Dental appointment"], created: [created] });
    vi.mocked(setImportedEventResponse).mockResolvedValueOnce({ organizerNotified: false });

    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment({ filename: "appointment.ics", mime_type: "text/calendar" })]}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Add appointment.ics to calendar" }));
    fireEvent.click(await screen.findByRole("button", { name: "Yes" }));
    await waitFor(() => expect(useToastStore.getState().currentToast?.message).toBe("Saved Yes."));
    expect(setImportedEventResponse).toHaveBeenCalledWith("acc-1", created, "accepted");
    useToastStore.getState().dismissToast();
  });

  it("toasts when saving the response fails and keeps the prompt open", async () => {
    vi.mocked(hasCalendarSupport).mockResolvedValue(true);
    mockFetchAttachment.mockResolvedValue({ data: btoa("BEGIN:VCALENDAR"), size: 10 });
    const created: ImportedCalendarEvent = {
      calendarId: "local", calendarRemoteId: "primary", remoteEventId: "remote-1", etag: null,
      uid: "appt-1", summary: "Dental appointment", organizerEmail: null,
      startTime: 1, endTime: 2, isAllDay: false, accountEmail: "me@example.com", accountDisplayName: null,
    };
    vi.mocked(addIcsEventsToAccount).mockResolvedValue({ added: 1, skipped: 0, summaries: ["Dental appointment"], created: [created] });
    vi.mocked(setImportedEventResponse).mockRejectedValue(new Error("Calendar rejected the response."));

    render(
      <AttachmentList
        accountId="acc-1"
        messageId="msg-1"
        attachments={[makeAttachment({ filename: "appointment.ics", mime_type: "text/calendar" })]}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Add appointment.ics to calendar" }));
    fireEvent.click(await screen.findByRole("button", { name: "No" }));
    await waitFor(() => expect(useToastStore.getState().currentToast?.message).toBe("Calendar rejected the response."));
    expect(screen.getByRole("dialog", { name: "Are you going?" })).toBeInTheDocument();
    useToastStore.getState().dismissToast();
  });

  it("renders native PDF page images when window.supermail.renderPdfPages is available", async () => {
    const renderPdfPages = vi.fn()
      .mockResolvedValueOnce({
        pageCount: 2,
        pages: [
          { pageNumber: 1, width: 612, height: 792, dataUrl: "data:image/webp;base64,PAGE1" },
        ],
      })
      .mockResolvedValueOnce({
        pageCount: 2,
        pages: [
          { pageNumber: 2, width: 612, height: 792, dataUrl: "data:image/webp;base64,PAGE2" },
        ],
      });
    const originalSupermail = window.supermail;
    window.supermail = { renderPdfPages };
    mockFetchAttachment.mockResolvedValue({
      data: btoa("%PDF-1.4 mock"),
      size: 13,
    });

    try {
      render(
        <AttachmentList
          accountId="acc-1"
          messageId="msg-1"
          attachments={[makeAttachment({ filename: "5763612733.pdf", mime_type: "application/pdf" })]}
        />,
      );

      fireEvent.click(screen.getByText("5763612733.pdf"));

      const page1Img = await screen.findByAltText("5763612733.pdf - Page 1");
      expect(page1Img).toHaveAttribute("src", "data:image/webp;base64,PAGE1");
      expect(document.querySelector("iframe")).toBeNull();
      expect(renderPdfPages).toHaveBeenCalledWith(
        expect.any(Uint8Array),
        expect.objectContaining({ startPage: 0, maxPages: 10 }),
      );

      fireEvent.click(screen.getByText("Load more pages (1 of 2 shown)"));

      const page2Img = await screen.findByAltText("5763612733.pdf - Page 2");
      expect(page2Img).toHaveAttribute("src", "data:image/webp;base64,PAGE2");
      expect(renderPdfPages).toHaveBeenLastCalledWith(
        expect.any(Uint8Array),
        expect.objectContaining({ startPage: 1, maxPages: 10 }),
      );
    } finally {
      window.supermail = originalSupermail;
    }
  });

  it("shows password-protected PDF error message from native renderer", async () => {
    const renderPdfPages = vi.fn().mockRejectedValue(
      new Error("This PDF is password-protected and cannot be previewed."),
    );
    const originalSupermail = window.supermail;
    window.supermail = { renderPdfPages };
    mockFetchAttachment.mockResolvedValue({
      data: btoa("%PDF-1.4 encrypted"),
      size: 18,
    });

    try {
      render(
        <AttachmentList
          accountId="acc-1"
          messageId="msg-1"
          attachments={[makeAttachment({ filename: "locked.pdf", mime_type: "application/pdf" })]}
        />,
      );

      fireEvent.click(screen.getByText("locked.pdf"));

      expect(
        await screen.findByText("This PDF is password-protected and cannot be previewed."),
      ).toBeInTheDocument();
    } finally {
      window.supermail = originalSupermail;
    }
  });
});

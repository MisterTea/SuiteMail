import { beforeEach, describe, expect, it, vi } from "vitest";
import { CalendarEventAlreadyExists, type CalendarEventData } from "./types";

const mocks = vi.hoisted(() => ({
  support: vi.fn(),
  create: vi.fn(),
  list: vi.fn(),
  findUid: vi.fn(),
  upsertCalendar: vi.fn(),
  cache: vi.fn(),
  account: vi.fn(),
  attend: vi.fn(),
  send: vi.fn(),
}));

vi.mock("./providerFactory", () => ({
  hasCalendarSupport: mocks.support,
  getCalendarProvider: async () => ({ type: "google_api", createEvent: mocks.create, listCalendars: mocks.list, setAttendance: mocks.attend }),
}));
vi.mock("./eventCreation", () => ({ cacheProviderEvent: mocks.cache }));
vi.mock("@/services/db/calendarEvents", () => ({ findCalendarEventByUid: mocks.findUid }));
vi.mock("@/services/db/calendars", () => ({ upsertCalendar: mocks.upsertCalendar }));
vi.mock("@/services/db/accounts", () => ({ getAccount: mocks.account }));
vi.mock("@/services/emailActions", () => ({ sendEmail: mocks.send }));

import { addIcsEventsToAccount, addToCalendarActionState, CALENDAR_UNAVAILABLE_REASON, setImportedEventResponse, type ImportedCalendarEvent } from "./icsImport";

const calendars = [
  { remoteId: "read-only", displayName: "Holidays", color: null, isPrimary: false, canCreate: false },
  { remoteId: "primary", displayName: "Main", color: "#188038", isPrimary: true, canCreate: true },
  { remoteId: "other", displayName: "Other", color: null, isPrimary: false, canCreate: true },
];

function ics(events: string): string {
  return `BEGIN:VCALENDAR\r\n${events}\r\nEND:VCALENDAR`;
}

function event(body: string): string {
  return `BEGIN:VEVENT\r\n${body}\r\nEND:VEVENT`;
}

describe("add to calendar visibility", () => {
  it("hides the action for ordinary files", () => {
    expect(addToCalendarActionState({ filename: "photo.png", mimeType: "image/png", calendarSupported: true })).toBe("hidden");
    expect(addToCalendarActionState({ filename: "notes.txt", mimeType: "text/plain", calendarSupported: true })).toBe("hidden");
  });

  it("enables the action for .ics and calendar MIME types when the account has a calendar", () => {
    expect(addToCalendarActionState({ filename: "appointment.ics", mimeType: "text/calendar", calendarSupported: true })).toBe("enabled");
    expect(addToCalendarActionState({ filename: "APPOINTMENT.ICS", mimeType: "application/octet-stream", calendarSupported: true })).toBe("enabled");
    expect(addToCalendarActionState({ filename: "invite.bin", mimeType: "text/calendar; method=REQUEST", calendarSupported: true })).toBe("enabled");
    expect(addToCalendarActionState({ filename: "invite.bin", mimeType: "application/ics", calendarSupported: true })).toBe("enabled");
  });

  it("disables the action when the account has no calendar and waits while support is unknown", () => {
    expect(addToCalendarActionState({ filename: "appointment.ics", mimeType: "text/calendar", calendarSupported: false })).toBe("disabled");
    expect(addToCalendarActionState({ filename: "appointment.ics", mimeType: "text/calendar", calendarSupported: null })).toBe("pending");
  });
});

describe("addIcsEventsToAccount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.support.mockResolvedValue(true);
    mocks.list.mockResolvedValue(calendars);
    mocks.findUid.mockResolvedValue(null);
    mocks.upsertCalendar.mockResolvedValue("local-calendar");
    mocks.cache.mockResolvedValue(undefined);
    mocks.account.mockResolvedValue({ email: "me@example.com", display_name: "Me" });
    mocks.send.mockResolvedValue({ success: true });
    mocks.attend.mockResolvedValue({ organizerNotified: false, event: { remoteEventId: "remote", summary: "Visit", startTime: 1, endTime: 2 } });
    mocks.create.mockImplementation(async (_calendarId: string, input: { summary: string; uid?: string; startTime: string; endTime: string }) => ({
      remoteEventId: `remote-${input.uid}`,
      uid: input.uid,
      summary: input.summary,
      startTime: Math.floor(Date.parse(input.startTime) / 1000),
      endTime: Math.floor(Date.parse(input.endTime) / 1000),
    }) satisfies Partial<CalendarEventData>);
  });

  it("adds the event to the account’s writable primary calendar", async () => {
    const result = await addIcsEventsToAccount("acc-1", ics(event([
      "UID:appt-1@clinic.example",
      "SUMMARY:Dental appointment",
      "LOCATION:Austin Dental Care",
      "DESCRIPTION:Cleaning",
      "DTSTART:20261215T170000Z",
      "DTEND:20261215T180000Z",
    ].join("\r\n"))));

    expect(mocks.create).toHaveBeenCalledWith("primary", expect.objectContaining({
      summary: "Dental appointment",
      location: "Austin Dental Care",
      description: "Cleaning",
      uid: "appt-1@clinic.example",
      startTime: "2026-12-15T17:00:00.000Z",
      endTime: "2026-12-15T18:00:00.000Z",
    }));
    expect(mocks.create.mock.calls[0]![1]).toEqual(expect.objectContaining({
      attendees: [{ email: "me@example.com", displayName: "Me", responseStatus: "needsAction" }],
      notifyAttendees: false,
    }));
    expect(mocks.create.mock.calls[0]![1].organizerEmail).toBeUndefined();
    expect(mocks.cache).toHaveBeenCalledWith("acc-1", "local-calendar", expect.objectContaining({ uid: "appt-1@clinic.example" }));
    expect(result.added).toBe(1);
    expect(result.created[0]).toEqual(expect.objectContaining({
      uid: "appt-1@clinic.example",
      remoteEventId: "remote-appt-1@clinic.example",
      accountEmail: "me@example.com",
      organizerEmail: null,
    }));
  });

  it("adds every event and keeps all-day dates", async () => {
    const result = await addIcsEventsToAccount("acc-1", ics([
      event(["UID:timed-1@example.com", "SUMMARY:Visit", "DTSTART:20261215T170000Z", "DTEND:20261215T180000Z"].join("\r\n")),
      event(["UID:day-1@example.com", "SUMMARY:Closed", "DTSTART;VALUE=DATE:20261215", "DTEND;VALUE=DATE:20261216"].join("\r\n")),
    ].join("\r\n")));

    expect(mocks.create).toHaveBeenCalledTimes(2);
    const allDay = mocks.create.mock.calls[1]![1];
    const start = new Date(2026, 11, 15);
    const end = new Date(2026, 11, 16);
    const iso = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    expect(allDay).toEqual(expect.objectContaining({ summary: "Closed", isAllDay: true, uid: "day-1@example.com", startTime: iso(start), endTime: iso(end) }));
    expect(result.added).toBe(2);
  });

  it("skips an event that is already stored for this account", async () => {
    mocks.findUid.mockResolvedValue({ id: "existing" });
    const result = await addIcsEventsToAccount("acc-1", ics(event([
      "UID:already@example.com",
      "SUMMARY:Dental appointment",
      "DTSTART:20261215T170000Z",
      "DTEND:20261215T180000Z",
    ].join("\r\n"))));

    expect(mocks.create).not.toHaveBeenCalled();
    expect(result).toEqual({ added: 0, skipped: 1, summaries: [], created: [] });
  });

  it("treats a provider UID conflict as already on the calendar", async () => {
    const existing = { remoteEventId: "remote-existing", uid: "conflict@example.com", summary: "Dental appointment", startTime: 1, endTime: 2 } as CalendarEventData;
    mocks.create.mockRejectedValue(new CalendarEventAlreadyExists(existing));
    const result = await addIcsEventsToAccount("acc-1", ics(event([
      "UID:conflict@example.com",
      "SUMMARY:Dental appointment",
      "DTSTART:20261215T170000Z",
      "DTEND:20261215T180000Z",
    ].join("\r\n"))));

    expect(result.added).toBe(0);
    expect(result.skipped).toBe(1);
    expect(mocks.cache).toHaveBeenCalledWith("acc-1", "local-calendar", expect.objectContaining({ remoteEventId: "remote-existing", uid: "conflict@example.com" }));
  });

  it("does not call the provider when the account has no calendar", async () => {
    mocks.support.mockResolvedValue(false);
    await expect(addIcsEventsToAccount("acc-1", ics(event("UID:none@example.com\r\nSUMMARY:Visit\r\nDTSTART:20261215T170000Z\r\nDTEND:20261215T180000Z")))).rejects.toThrow(CALENDAR_UNAVAILABLE_REASON);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("explains a calendar with no writable calendar", async () => {
    mocks.list.mockResolvedValue([{ remoteId: "ro", displayName: "Read", color: null, isPrimary: true, canCreate: false }]);
    await expect(addIcsEventsToAccount("acc-1", ics(event("UID:ro@example.com\r\nSUMMARY:Visit\r\nDTSTART:20261215T170000Z\r\nDTEND:20261215T180000Z")))).rejects.toThrow("no calendar you can add events to");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("uses another writable calendar when the primary calendar is read-only", async () => {
    mocks.list.mockResolvedValue([
      { remoteId: "primary", displayName: "Main", color: null, isPrimary: true, canCreate: false },
      { remoteId: "writable", displayName: "Work", color: null, isPrimary: false, canCreate: true },
    ]);
    await addIcsEventsToAccount("acc-1", ics(event("UID:fallback@example.com\r\nSUMMARY:Visit\r\nDTSTART:20261215T170000Z\r\nDTEND:20261215T180000Z")));
    expect(mocks.create).toHaveBeenCalledWith("writable", expect.objectContaining({ uid: "fallback@example.com" }));
  });

  it("keeps the organizer and records this mailbox as needs-action", async () => {
    const result = await addIcsEventsToAccount("acc-1", ics(event([
      "UID:org@example.com",
      "SUMMARY:Visit",
      "ORGANIZER:mailto:clinic@example.com",
      "DTSTART:20261215T170000Z",
      "DTEND:20261215T180000Z",
    ].join("\r\n"))));
    expect(mocks.create.mock.calls[0]![1].organizerEmail).toBe("clinic@example.com");
    expect(result.created[0]?.organizerEmail).toBe("clinic@example.com");
  });
});

describe("setImportedEventResponse", () => {
  const imported = (organizer: string | null): ImportedCalendarEvent => ({
    calendarId: "local-calendar",
    calendarRemoteId: "primary",
    remoteEventId: "remote-1",
    etag: null,
    uid: "appt-1@clinic.example",
    summary: "Dental appointment",
    organizerEmail: organizer,
    startTime: Math.floor(Date.parse("2026-12-15T17:00:00Z") / 1000),
    endTime: Math.floor(Date.parse("2026-12-15T18:00:00Z") / 1000),
    isAllDay: false,
    accountEmail: "me@example.com",
    accountDisplayName: "Me",
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.attend.mockResolvedValue({ organizerNotified: false, event: { remoteEventId: "remote-1", summary: "Dental appointment", startTime: 1, endTime: 2, attendeesJson: null } });
    mocks.cache.mockResolvedValue(undefined);
    mocks.send.mockResolvedValue({ success: true });
  });

  it("writes the chosen attendance and emails the organizer when the calendar did not", async () => {
    const result = await setImportedEventResponse("acc-1", imported("clinic@example.com"), "accepted");
    expect(mocks.attend).toHaveBeenCalledWith("primary", "remote-1", expect.objectContaining({
      email: "me@example.com",
      response: "accepted",
      notifyOrganizer: true,
      organizerEmail: "clinic@example.com",
    }));
    expect(mocks.send).toHaveBeenCalledWith("acc-1", expect.any(String));
    expect(result.organizerNotified).toBe(true);
  });

  it("does not email the organizer when this mailbox is the organizer", async () => {
    await setImportedEventResponse("acc-1", imported("me@example.com"), "tentative");
    expect(mocks.attend).toHaveBeenCalledWith("primary", "remote-1", expect.objectContaining({ response: "tentative", notifyOrganizer: false }));
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("does not send a second reply when the calendar backend already notified the organizer", async () => {
    mocks.attend.mockResolvedValue({ organizerNotified: true, event: { remoteEventId: "remote-1", summary: "Dental appointment", startTime: 1, endTime: 2 } });
    const result = await setImportedEventResponse("acc-1", imported("clinic@example.com"), "declined");
    expect(mocks.send).not.toHaveBeenCalled();
    expect(result.organizerNotified).toBe(true);
  });

  it("reports a failed organizer reply", async () => {
    mocks.send.mockResolvedValue({ success: false, error: "Mailbox offline" });
    await expect(setImportedEventResponse("acc-1", imported("clinic@example.com"), "accepted")).rejects.toThrow("Mailbox offline");
  });
});

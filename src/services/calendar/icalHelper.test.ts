import { generateVEvent, generateVEventReply, parseICalendar, parseVEvent } from "./icalHelper";
import type { CreateEventInput } from "./types";

beforeEach(() => {
  crypto.randomUUID = vi.fn(() => "test-uuid-1234") as () => `${string}-${string}-${string}-${string}-${string}`;
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2025-06-15T10:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("generateVEvent", () => {
  it("generates a basic event with summary and times", () => {
    const event: CreateEventInput = {
      summary: "Team Meeting",
      startTime: "2025-06-20T14:00:00Z",
      endTime: "2025-06-20T15:00:00Z",
    };

    const result = generateVEvent(event);

    expect(result).toContain("BEGIN:VCALENDAR");
    expect(result).toContain("VERSION:2.0");
    expect(result).toContain("PRODID:-//SuiteMail//CalDAV Client//EN");
    expect(result).toContain("BEGIN:VEVENT");
    expect(result).toContain("UID:test-uuid-1234");
    expect(result).toContain("SUMMARY:Team Meeting");
    expect(result).toContain("DTSTART:20250620T140000Z");
    expect(result).toContain("DTEND:20250620T150000Z");
    expect(result).toContain("END:VEVENT");
    expect(result).toContain("END:VCALENDAR");
  });

  it("uses provided UID when given", () => {
    const event: CreateEventInput = {
      summary: "Test",
      startTime: "2025-06-20T14:00:00Z",
      endTime: "2025-06-20T15:00:00Z",
    };

    const result = generateVEvent(event, "custom-uid-5678");

    expect(result).toContain("UID:custom-uid-5678");
    expect(result).not.toContain("test-uuid-1234");
  });

  it("generates an all-day event with VALUE=DATE format", () => {
    const event: CreateEventInput = {
      summary: "Holiday",
      startTime: "2025-12-25T00:00:00Z",
      endTime: "2025-12-26T00:00:00Z",
      isAllDay: true,
    };

    const result = generateVEvent(event);

    expect(result).toContain("DTSTART;VALUE=DATE:20251225");
    expect(result).toContain("DTEND;VALUE=DATE:20251226");
    expect(result).not.toContain("DTSTART:2025");
  });

  it("includes description when provided", () => {
    const event: CreateEventInput = {
      summary: "Review",
      description: "Quarterly review meeting",
      startTime: "2025-06-20T14:00:00Z",
      endTime: "2025-06-20T15:00:00Z",
    };

    const result = generateVEvent(event);

    expect(result).toContain("DESCRIPTION:Quarterly review meeting");
  });

  it("includes location when provided", () => {
    const event: CreateEventInput = {
      summary: "Lunch",
      location: "Conference Room B",
      startTime: "2025-06-20T12:00:00Z",
      endTime: "2025-06-20T13:00:00Z",
    };

    const result = generateVEvent(event);

    expect(result).toContain("LOCATION:Conference Room B");
  });

  it("includes attendees with RSVP", () => {
    const event: CreateEventInput = {
      summary: "Standup",
      startTime: "2025-06-20T09:00:00Z",
      endTime: "2025-06-20T09:15:00Z",
      attendees: [
        { email: "alice@example.com" },
        { email: "bob@example.com" },
      ],
    };

    const result = generateVEvent(event);

    expect(result).toContain("ATTENDEE;RSVP=TRUE:mailto:alice@example.com");
    expect(result).toContain("ATTENDEE;RSVP=TRUE:mailto:bob@example.com");
  });

  it("escapes special characters in text fields", () => {
    const event: CreateEventInput = {
      summary: "Meeting; with, special\\chars",
      description: "Line1\nLine2",
      location: "Room A; Floor 2, Building 1",
      startTime: "2025-06-20T14:00:00Z",
      endTime: "2025-06-20T15:00:00Z",
    };

    const result = generateVEvent(event);

    expect(result).toContain("SUMMARY:Meeting\\; with\\, special\\\\chars");
    expect(result).toContain("DESCRIPTION:Line1\\nLine2");
    expect(result).toContain("LOCATION:Room A\\; Floor 2\\, Building 1");
  });

  it("uses CRLF line endings", () => {
    const event: CreateEventInput = {
      summary: "Test",
      startTime: "2025-06-20T14:00:00Z",
      endTime: "2025-06-20T15:00:00Z",
    };

    const result = generateVEvent(event);

    expect(result).toContain("\r\n");
    const lines = result.split("\r\n");
    expect(lines[0]).toBe("BEGIN:VCALENDAR");
  });

  it("omits description and location when not provided", () => {
    const event: CreateEventInput = {
      summary: "Simple",
      startTime: "2025-06-20T14:00:00Z",
      endTime: "2025-06-20T15:00:00Z",
    };

    const result = generateVEvent(event);

    expect(result).not.toContain("DESCRIPTION:");
    expect(result).not.toContain("LOCATION:");
    expect(result).not.toContain("ATTENDEE");
  });

  it("writes the mailbox attendee PARTSTAT", () => {
    const result = generateVEvent({
      summary: "Visit",
      startTime: "2026-12-15T17:00:00Z",
      endTime: "2026-12-15T18:00:00Z",
      organizerEmail: "clinic@example.com",
      attendees: [{ email: "me@example.com", displayName: "Me", responseStatus: "needsAction" }],
    }, "appt-1");
    expect(result).toContain("ORGANIZER:mailto:clinic@example.com");
    expect(result).toContain("ATTENDEE;PARTSTAT=NEEDS-ACTION;CN=Me;RSVP=TRUE:mailto:me@example.com");
  });

  it("includes DTSTAMP with current UTC time", () => {
    const event: CreateEventInput = {
      summary: "Test",
      startTime: "2025-06-20T14:00:00Z",
      endTime: "2025-06-20T15:00:00Z",
    };

    const result = generateVEvent(event);

    expect(result).toContain("DTSTAMP:20250615T100000Z");
  });
});

describe("generateVEventReply", () => {
  it("generates an iTIP REPLY with ACCEPTED status", () => {
    const result = generateVEventReply({
      uid: "invite-123",
      summary: "Sprint Planning",
      organizerEmail: "boss@acme.com",
      userEmail: "dev@acme.com",
      userDisplayName: "Lead Developer",
      startTime: 1750428000,
      endTime: 1750431600,
      responseStatus: "accepted",
    });

    expect(result).toContain("METHOD:REPLY");
    expect(result).toContain("UID:invite-123");
    expect(result).toContain("ORGANIZER:mailto:boss@acme.com");
    expect(result).toContain("ATTENDEE;PARTSTAT=ACCEPTED;CN=Lead Developer:mailto:dev@acme.com");
    expect(result).toContain("SUMMARY:Sprint Planning");
  });

  it("generates an iTIP REPLY with DECLINED status and comment", () => {
    const result = generateVEventReply({
      uid: "invite-456",
      summary: "Conflict Meeting",
      organizerEmail: "organizer@example.com",
      userEmail: "me@example.com",
      responseStatus: "declined",
      comment: "I have a conflict at this time.",
    });

    expect(result).toContain("METHOD:REPLY");
    expect(result).toContain("ATTENDEE;PARTSTAT=DECLINED:mailto:me@example.com");
    expect(result).toContain("COMMENT:I have a conflict at this time.");
  });
});

describe("parseVEvent", () => {
  it("parses a basic VEVENT", () => {
    const ical = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:abc-123",
      "SUMMARY:Team Sync",
      "DTSTART:20250620T140000Z",
      "DTEND:20250620T150000Z",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const result = parseVEvent(ical);

    expect(result.uid).toBe("abc-123");
    expect(result.summary).toBe("Team Sync");
    expect(result.isAllDay).toBe(false);
    expect(result.startTime).toBe(Math.floor(new Date("2025-06-20T14:00:00Z").getTime() / 1000));
    expect(result.endTime).toBe(Math.floor(new Date("2025-06-20T15:00:00Z").getTime() / 1000));
    expect(result.remoteEventId).toBe("abc-123");
    expect(result.status).toBe("confirmed");
    expect(result.etag).toBeNull();
    expect(result.htmlLink).toBeNull();
  });

  it("parses an all-day event with VALUE=DATE", () => {
    const ical = [
      "BEGIN:VEVENT",
      "UID:allday-1",
      "SUMMARY:Conference",
      "DTSTART;VALUE=DATE:20250701",
      "DTEND;VALUE=DATE:20250703",
      "END:VEVENT",
    ].join("\r\n");

    const result = parseVEvent(ical);

    expect(result.isAllDay).toBe(true);
    expect(result.summary).toBe("Conference");
    const expectedStart = Math.floor(new Date(2025, 6, 1).getTime() / 1000);
    const expectedEnd = Math.floor(new Date(2025, 6, 3).getTime() / 1000);
    expect(result.startTime).toBe(expectedStart);
    expect(result.endTime).toBe(expectedEnd);
  });

  it("parses description and location", () => {
    const ical = [
      "BEGIN:VEVENT",
      "UID:detail-1",
      "SUMMARY:Workshop",
      "DESCRIPTION:Learn new things",
      "LOCATION:Main Hall",
      "DTSTART:20250620T090000Z",
      "DTEND:20250620T170000Z",
      "END:VEVENT",
    ].join("\r\n");

    const result = parseVEvent(ical);

    expect(result.description).toBe("Learn new things");
    expect(result.location).toBe("Main Hall");
  });

  it("parses attendees with CN and PARTSTAT", () => {
    const ical = [
      "BEGIN:VEVENT",
      "UID:attend-1",
      "SUMMARY:Planning",
      'ATTENDEE;CN="Alice Smith";PARTSTAT=ACCEPTED:mailto:alice@example.com',
      "ATTENDEE;CN=Bob;PARTSTAT=TENTATIVE:mailto:bob@example.com",
      "DTSTART:20250620T100000Z",
      "DTEND:20250620T110000Z",
      "END:VEVENT",
    ].join("\r\n");

    const result = parseVEvent(ical);

    expect(result.attendeesJson).not.toBeNull();
    const attendees = JSON.parse(result.attendeesJson!);
    expect(attendees).toHaveLength(2);
    expect(attendees[0]).toEqual({
      email: "alice@example.com",
      displayName: "Alice Smith",
      responseStatus: "accepted",
    });
    expect(attendees[1]).toEqual({
      email: "bob@example.com",
      displayName: "Bob",
      responseStatus: "tentative",
    });
  });

  it("parses organizer email", () => {
    const ical = [
      "BEGIN:VEVENT",
      "UID:org-1",
      "SUMMARY:Review",
      "ORGANIZER;CN=Manager:mailto:manager@example.com",
      "DTSTART:20250620T100000Z",
      "DTEND:20250620T110000Z",
      "END:VEVENT",
    ].join("\r\n");

    const result = parseVEvent(ical);

    expect(result.organizerEmail).toBe("manager@example.com");
  });

  it("parses STATUS field", () => {
    const ical = [
      "BEGIN:VEVENT",
      "UID:status-1",
      "SUMMARY:Cancelled Event",
      "STATUS:CANCELLED",
      "DTSTART:20250620T100000Z",
      "DTEND:20250620T110000Z",
      "END:VEVENT",
    ].join("\r\n");

    const result = parseVEvent(ical);

    expect(result.status).toBe("cancelled");
  });

  it("handles missing fields gracefully", () => {
    const ical = [
      "BEGIN:VEVENT",
      "UID:minimal-1",
      "END:VEVENT",
    ].join("\r\n");

    const result = parseVEvent(ical);

    expect(result.uid).toBe("minimal-1");
    expect(result.summary).toBeNull();
    expect(result.description).toBeNull();
    expect(result.location).toBeNull();
    expect(result.organizerEmail).toBeNull();
    expect(result.attendeesJson).toBeNull();
    expect(result.startTime).toBe(0);
    // endTime defaults to startTime + 3600 when missing
    expect(result.endTime).toBe(3600);
  });

  it("uses href as remoteEventId when provided", () => {
    const ical = [
      "BEGIN:VEVENT",
      "UID:uid-1",
      "DTSTART:20250620T100000Z",
      "DTEND:20250620T110000Z",
      "END:VEVENT",
    ].join("\r\n");

    const result = parseVEvent(ical, "/calendars/cal1/events/event-abc.ics");

    expect(result.remoteEventId).toBe("/calendars/cal1/events/event-abc.ics");
  });

  it("falls back to randomUUID when no UID and no href", () => {
    const ical = [
      "BEGIN:VEVENT",
      "SUMMARY:No UID",
      "DTSTART:20250620T100000Z",
      "DTEND:20250620T110000Z",
      "END:VEVENT",
    ].join("\r\n");

    const result = parseVEvent(ical);

    expect(result.remoteEventId).toBe("test-uuid-1234");
    expect(result.uid).toBeNull();
  });

  it("unescapes special characters in text fields", () => {
    const ical = [
      "BEGIN:VEVENT",
      "UID:esc-1",
      "SUMMARY:Meeting\\; with\\, special\\\\chars",
      "DESCRIPTION:Line1\\nLine2",
      "LOCATION:Room A\\; Floor 2",
      "DTSTART:20250620T100000Z",
      "DTEND:20250620T110000Z",
      "END:VEVENT",
    ].join("\r\n");

    const result = parseVEvent(ical);

    expect(result.summary).toBe("Meeting; with, special\\chars");
    expect(result.description).toBe("Line1\nLine2");
    expect(result.location).toBe("Room A; Floor 2");
  });

  it("unfolds continuation lines (RFC 5545)", () => {
    const ical = [
      "BEGIN:VEVENT",
      "UID:fold-1",
      "SUMMARY:This is a very long summ",
      " ary that was folded",
      "DTSTART:20250620T100000Z",
      "DTEND:20250620T110000Z",
      "END:VEVENT",
    ].join("\r\n");

    const result = parseVEvent(ical);

    expect(result.summary).toBe("This is a very long summary that was folded");
  });

  it("unfolds continuation lines with tab", () => {
    const ical = [
      "BEGIN:VEVENT",
      "UID:fold-tab-1",
      "SUMMARY:Folded with",
      "\ttab character",
      "DTSTART:20250620T100000Z",
      "DTEND:20250620T110000Z",
      "END:VEVENT",
    ].join("\r\n");

    const result = parseVEvent(ical);

    expect(result.summary).toBe("Folded withtab character");
  });

  it("handles values containing colons", () => {
    const ical = [
      "BEGIN:VEVENT",
      "UID:colon-1",
      "SUMMARY:Meeting at 10:30:00",
      "DTSTART:20250620T100000Z",
      "DTEND:20250620T110000Z",
      "END:VEVENT",
    ].join("\r\n");

    const result = parseVEvent(ical);

    expect(result.summary).toBe("Meeting at 10:30:00");
  });

  it("parses non-UTC datetime (no Z suffix)", () => {
    const ical = [
      "BEGIN:VEVENT",
      "UID:local-1",
      "DTSTART:20250620T140000",
      "DTEND:20250620T150000",
      "END:VEVENT",
    ].join("\r\n");

    const result = parseVEvent(ical);

    // Local time -- new Date(2025, 5, 20, 14, 0, 0)
    const expectedStart = Math.floor(new Date(2025, 5, 20, 14, 0, 0).getTime() / 1000);
    const expectedEnd = Math.floor(new Date(2025, 5, 20, 15, 0, 0).getTime() / 1000);
    expect(result.startTime).toBe(expectedStart);
    expect(result.endTime).toBe(expectedEnd);
  });

  it("stores original icalData on the result", () => {
    const ical = [
      "BEGIN:VEVENT",
      "UID:raw-1",
      "SUMMARY:Test",
      "DTSTART:20250620T100000Z",
      "DTEND:20250620T110000Z",
      "END:VEVENT",
    ].join("\r\n");

    const result = parseVEvent(ical);

    expect(result.icalData).toBe(ical);
  });

  it("handles attendees without CN or PARTSTAT", () => {
    const ical = [
      "BEGIN:VEVENT",
      "UID:att-simple",
      "ATTENDEE;RSVP=TRUE:mailto:plain@example.com",
      "DTSTART:20250620T100000Z",
      "DTEND:20250620T110000Z",
      "END:VEVENT",
    ].join("\r\n");

    const result = parseVEvent(ical);
    const attendees = JSON.parse(result.attendeesJson!);

    expect(attendees).toHaveLength(1);
    expect(attendees[0].email).toBe("plain@example.com");
    expect(attendees[0].displayName).toBeUndefined();
    expect(attendees[0].responseStatus).toBeUndefined();
  });
});

describe("round-trip: generateVEvent -> parseVEvent", () => {
  it("preserves basic event data through generate and parse", () => {
    const input: CreateEventInput = {
      summary: "Round Trip Test",
      description: "Testing full cycle",
      location: "Office",
      startTime: "2025-07-01T09:00:00Z",
      endTime: "2025-07-01T10:30:00Z",
    };

    const ical = generateVEvent(input, "roundtrip-uid");
    const parsed = parseVEvent(ical);

    expect(parsed.uid).toBe("roundtrip-uid");
    expect(parsed.summary).toBe("Round Trip Test");
    expect(parsed.description).toBe("Testing full cycle");
    expect(parsed.location).toBe("Office");
    expect(parsed.isAllDay).toBe(false);
    expect(parsed.startTime).toBe(Math.floor(new Date("2025-07-01T09:00:00Z").getTime() / 1000));
    expect(parsed.endTime).toBe(Math.floor(new Date("2025-07-01T10:30:00Z").getTime() / 1000));
  });

  it("preserves all-day event data through round-trip", () => {
    const input: CreateEventInput = {
      summary: "Vacation",
      startTime: "2025-08-01T00:00:00Z",
      endTime: "2025-08-08T00:00:00Z",
      isAllDay: true,
    };

    const ical = generateVEvent(input, "allday-rt");
    const parsed = parseVEvent(ical);

    expect(parsed.uid).toBe("allday-rt");
    expect(parsed.summary).toBe("Vacation");
    expect(parsed.isAllDay).toBe(true);
  });

  it("preserves attendee emails through round-trip", () => {
    const input: CreateEventInput = {
      summary: "Group Call",
      startTime: "2025-07-01T15:00:00Z",
      endTime: "2025-07-01T16:00:00Z",
      attendees: [
        { email: "dev@example.com" },
        { email: "pm@example.com" },
      ],
    };

    const ical = generateVEvent(input, "att-rt");
    const parsed = parseVEvent(ical);

    const attendees = JSON.parse(parsed.attendeesJson!);
    expect(attendees).toHaveLength(2);
    expect(attendees[0].email).toBe("dev@example.com");
    expect(attendees[1].email).toBe("pm@example.com");
  });

  it("preserves special characters through round-trip", () => {
    const input: CreateEventInput = {
      summary: "Review; Q2, Results\\Final",
      description: "Line one\nLine two\nLine three",
      location: "Building A; Room 3, Floor 2",
      startTime: "2025-07-01T09:00:00Z",
      endTime: "2025-07-01T10:00:00Z",
    };

    const ical = generateVEvent(input, "escape-rt");
    const parsed = parseVEvent(ical);

    expect(parsed.summary).toBe("Review; Q2, Results\\Final");
    expect(parsed.description).toBe("Line one\nLine two\nLine three");
    expect(parsed.location).toBe("Building A; Room 3, Floor 2");
  });
});

describe("parseICalendar", () => {
  const zoneBlock = [
    "BEGIN:VTIMEZONE",
    "TZID:Office/DST",
    "BEGIN:DAYLIGHT",
    "DTSTART:20070311T020000",
    "TZOFFSETFROM:-0600",
    "TZOFFSETTO:-0500",
    "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
    "END:DAYLIGHT",
    "BEGIN:STANDARD",
    "DTSTART:20071104T020000",
    "TZOFFSETFROM:-0500",
    "TZOFFSETTO:-0600",
    "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
    "END:STANDARD",
    "END:VTIMEZONE",
  ];

  it("parses summary, location, description, and an IANA time zone", () => {
    const ical = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:appt-1@clinic.example",
      "SUMMARY:Dental appointment",
      "LOCATION:Austin Dental Care",
      "DESCRIPTION:Cleaning and exam",
      "DTSTART;TZID=America/Chicago:20261215T110000",
      "DTEND;TZID=America/Chicago:20261215T120000",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const [event] = parseICalendar(ical);

    expect(event!.uid).toBe("appt-1@clinic.example");
    expect(event!.summary).toBe("Dental appointment");
    expect(event!.location).toBe("Austin Dental Care");
    expect(event!.description).toBe("Cleaning and exam");
    expect(event!.isAllDay).toBe(false);
    expect(event!.startTime).toBe(Math.floor(Date.parse("2026-12-15T17:00:00Z") / 1000));
    expect(event!.endTime).toBe(Math.floor(Date.parse("2026-12-15T18:00:00Z") / 1000));
  });

  it("applies daylight saving for an IANA time zone", () => {
    const ical = [
      "BEGIN:VEVENT",
      "UID:summer-1",
      "SUMMARY:Summer visit",
      "DTSTART;TZID=America/Chicago:20260715T110000",
      "DTEND;TZID=America/Chicago:20260715T120000",
      "END:VEVENT",
    ].join("\r\n");

    const [event] = parseICalendar(ical);

    expect(event!.startTime).toBe(Math.floor(Date.parse("2026-07-15T16:00:00Z") / 1000));
    expect(event!.endTime).toBe(Math.floor(Date.parse("2026-07-15T17:00:00Z") / 1000));
  });

  it("maps a Windows time zone name onto the IANA zone", () => {
    const ical = [
      "BEGIN:VEVENT",
      "UID:windows-1",
      "SUMMARY:Visit",
      'DTSTART;TZID="Central Standard Time":20261215T110000',
      "DTEND;TZID=Central Standard Time:20261215T120000",
      "END:VEVENT",
    ].join("\r\n");

    const [event] = parseICalendar(ical);

    expect(event!.startTime).toBe(Math.floor(Date.parse("2026-12-15T17:00:00Z") / 1000));
  });

  it("uses VTIMEZONE offsets, including daylight and standard rules", () => {
    const winter = [
      "BEGIN:VCALENDAR",
      ...zoneBlock,
      "BEGIN:VEVENT",
      "UID:winter-1",
      "SUMMARY:Winter visit",
      "DTSTART;TZID=Office/DST:20261215T110000",
      "DTEND;TZID=Office/DST:20261215T120000",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const summer = [
      "BEGIN:VCALENDAR",
      ...zoneBlock,
      "BEGIN:VEVENT",
      "UID:summer-zone",
      "SUMMARY:Summer visit",
      "DTSTART;TZID=Office/DST:20260715T110000",
      "DTEND;TZID=Office/DST:20260715T120000",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    expect(parseICalendar(winter)[0]!.startTime).toBe(Math.floor(Date.parse("2026-12-15T17:00:00Z") / 1000));
    expect(parseICalendar(summer)[0]!.startTime).toBe(Math.floor(Date.parse("2026-07-15T16:00:00Z") / 1000));
    expect(parseICalendar(winter)[0]!.startTime).toBeGreaterThan(Math.floor(Date.parse("2020-01-01T00:00:00Z") / 1000));
  });

  it("keeps an all-day event on its calendar dates", () => {
    const ical = [
      "BEGIN:VEVENT",
      "UID:all-day-1",
      "SUMMARY:Office closed",
      "DTSTART;VALUE=DATE:20261215",
      "DTEND;VALUE=DATE:20261216",
      "END:VEVENT",
    ].join("\r\n");

    const [event] = parseICalendar(ical);

    expect(event!.isAllDay).toBe(true);
    expect(event!.startTime).toBe(Math.floor(new Date(2026, 11, 15).getTime() / 1000));
    expect(event!.endTime).toBe(Math.floor(new Date(2026, 11, 16).getTime() / 1000));
  });

  it("returns every VEVENT separately", () => {
    const ical = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:one@example.com",
      "SUMMARY:First",
      "DTSTART:20261215T170000Z",
      "DTEND:20261215T180000Z",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:two@example.com",
      "SUMMARY:Second",
      "LOCATION:Room 2",
      "DTSTART:20261216T150000Z",
      "DTEND:20261216T160000Z",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const events = parseICalendar(ical);

    expect(events.map((event) => event.summary)).toEqual(["First", "Second"]);
    expect(events.map((event) => event.uid)).toEqual(["one@example.com", "two@example.com"]);
    expect(events[1]!.location).toBe("Room 2");
    expect(parseVEvent(ical).summary).toBe("First");
  });
});

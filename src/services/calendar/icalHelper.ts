import type { CalendarEventData, CreateEventInput, UpdateEventInput, EventReplyInput } from "./types";

/**
 * Generate a VEVENT iCalendar string from event input.
 */
export function generateVEvent(event: CreateEventInput | UpdateEventInput, uid?: string): string {
  const eventUid = uid ?? crypto.randomUUID();
  const now = formatDateTimeUTC(new Date());

  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//SuiteMail//CalDAV Client//EN",
    "BEGIN:VEVENT",
    `UID:${eventUid}`,
    `DTSTAMP:${now}`,
  ];

  if (event.summary) {
    lines.push(`SUMMARY:${escapeICalText(event.summary)}`);
  }

  if (event.startTime && event.endTime) {
    if (event.isAllDay) {
      lines.push(`DTSTART;VALUE=DATE:${formatDateOnly(new Date(event.startTime))}`);
      lines.push(`DTEND;VALUE=DATE:${formatDateOnly(new Date(event.endTime))}`);
    } else {
      lines.push(`DTSTART:${formatDateTimeUTC(new Date(event.startTime))}`);
      lines.push(`DTEND:${formatDateTimeUTC(new Date(event.endTime))}`);
    }
  }

  if (event.description) {
    lines.push(`DESCRIPTION:${escapeICalText(event.description)}`);
  }

  if (event.location) {
    lines.push(`LOCATION:${escapeICalText(event.location)}`);
  }

  if ("attendees" in event && event.attendees) {
    if (event.organizerEmail) {
      lines.push(`ORGANIZER:mailto:${event.organizerEmail}`);
    }
    for (const attendee of event.attendees) {
      const part = attendee.responseStatus ? `;PARTSTAT=${partStatToken(attendee.responseStatus)}` : "";
      const name = attendee.displayName ? `;CN=${escapeICalText(attendee.displayName)}` : "";
      lines.push(`ATTENDEE${part}${name};RSVP=TRUE:mailto:${attendee.email}`);
    }
  }

  lines.push("END:VEVENT");
  lines.push("END:VCALENDAR");

  return lines.join("\r\n");
}

function partStatToken(status: string): string {
  switch (status) {
    case "accepted": return "ACCEPTED";
    case "declined": return "DECLINED";
    case "tentative": return "TENTATIVE";
    case "needsAction":
    case "needs-action": return "NEEDS-ACTION";
    default: return status.toUpperCase();
  }
}

/**
 * Generate an iTIP REPLY (RFC 5546) iCalendar string for responding to an event invite.
 */
export function generateVEventReply(input: EventReplyInput): string {
  const now = formatDateTimeUTC(new Date());
  const partStat = input.responseStatus.toUpperCase();
  const cnParam = input.userDisplayName ? `;CN=${escapeICalText(input.userDisplayName)}` : "";

  const stripCrLf = (s: string) => s.replace(/[\r\n]+/g, "");
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//SuiteMail//Calendar Client//EN",
    "METHOD:REPLY",
    "BEGIN:VEVENT",
    `UID:${stripCrLf(input.uid)}`,
    `DTSTAMP:${now}`,
    `ORGANIZER:mailto:${stripCrLf(input.organizerEmail)}`,
    `ATTENDEE;PARTSTAT=${partStat}${cnParam}:mailto:${stripCrLf(input.userEmail)}`,
    `SUMMARY:${escapeICalText(input.summary)}`,
  ];

  if (input.startTime && input.endTime) {
    const startDate = typeof input.startTime === "number" ? new Date(input.startTime * 1000) : new Date(input.startTime);
    const endDate = typeof input.endTime === "number" ? new Date(input.endTime * 1000) : new Date(input.endTime);
    if (input.isAllDay) {
      lines.push(`DTSTART;VALUE=DATE:${formatDateOnly(startDate)}`);
      lines.push(`DTEND;VALUE=DATE:${formatDateOnly(endDate)}`);
    } else {
      lines.push(`DTSTART:${formatDateTimeUTC(startDate)}`);
      lines.push(`DTEND:${formatDateTimeUTC(endDate)}`);
    }
  }

  if (input.comment) {
    lines.push(`COMMENT:${escapeICalText(input.comment)}`);
  }

  lines.push("END:VEVENT");
  lines.push("END:VCALENDAR");

  return lines.join("\r\n");
}

interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

interface ZoneObservance {
  offsetTo: number;
  offsetFrom: number;
  start: WallTime | null;
  rrule: string | null;
}

interface TimedValue {
  raw: string;
  tzid: string | null;
  utc: boolean;
  dateOnly: boolean;
}

/**
 * Parse every VEVENT in an iCalendar document.
 * Time zones come from an IANA TZID, a Windows timezone name, or the file's VTIMEZONE rules.
 */
export function parseICalendar(icalData: string): CalendarEventData[] {
  const lines = unfoldLines(icalData);
  const zones = indexTimeZones(extractBlocks(lines, "VTIMEZONE"));
  const events = extractBlocks(lines, "VEVENT");
  const blocks = events.length > 0 ? events : [lines];
  return blocks.map((block) => parseEventBlock(block, zones));
}

/**
 * Parse a VEVENT from iCalendar data into CalendarEventData.
 * When the text contains several events, this returns the first one.
 */
export function parseVEvent(icalData: string, href?: string): CalendarEventData {
  const event = parseICalendar(icalData)[0] ?? blankEvent();
  return {
    ...event,
    remoteEventId: href ?? event.uid ?? crypto.randomUUID(),
    icalData,
  };
}

function blankEvent(): CalendarEventData {
  return {
    remoteEventId: crypto.randomUUID(),
    uid: null,
    etag: null,
    summary: null,
    description: null,
    location: null,
    startTime: 0,
    endTime: 3600,
    isAllDay: false,
    status: "confirmed",
    organizerEmail: null,
    attendeesJson: null,
    htmlLink: null,
    icalData: null,
  };
}

function parseEventBlock(lines: string[], zones: Map<string, ZoneObservance[]>): CalendarEventData {
  let uid: string | null = null;
  let summary: string | null = null;
  let description: string | null = null;
  let location: string | null = null;
  let start: TimedValue | null = null;
  let end: TimedValue | null = null;
  let status = "confirmed";
  let organizerEmail: string | null = null;
  const attendees: { email: string; displayName?: string; responseStatus?: string }[] = [];

  for (const line of lines) {
    const parsed = splitProperty(line);
    if (!parsed) continue;
    const { name, value, params } = parsed;

    switch (name) {
      case "UID":
        uid = value.trim();
        break;
      case "SUMMARY":
        summary = unescapeICalText(value);
        break;
      case "DESCRIPTION":
        description = unescapeICalText(value);
        break;
      case "LOCATION":
        location = unescapeICalText(value);
        break;
      case "DTSTART":
        start = readTimedValue(value, params);
        break;
      case "DTEND":
        end = readTimedValue(value, params);
        break;
      case "STATUS":
        status = value.trim().toLowerCase();
        break;
      case "ORGANIZER": {
        const mailto = value.match(/mailto:(.+)/i);
        if (mailto) organizerEmail = mailto[1]!.trim();
        break;
      }
      case "ATTENDEE": {
        const attendeeMailto = value.match(/mailto:(.+)/i);
        if (attendeeMailto) {
          const cn = params.get("CN");
          const partstat = params.get("PARTSTAT");
          attendees.push({
            email: attendeeMailto[1]!.trim(),
            displayName: cn?.replace(/^"(.*)"$/, "$1"),
            responseStatus: partstat?.toLowerCase(),
          });
        }
        break;
      }
    }
  }

  const isAllDay = start?.dateOnly === true;
  const startTime = start ? wallToUnix(start, isAllDay, zones) : 0;
  const endTime = end ? wallToUnix(end, isAllDay, zones) : startTime + 3600;

  return {
    remoteEventId: uid ?? crypto.randomUUID(),
    uid,
    etag: null,
    summary,
    description,
    location,
    startTime,
    endTime,
    isAllDay,
    status,
    organizerEmail,
    attendeesJson: attendees.length > 0 ? JSON.stringify(attendees) : null,
    htmlLink: null,
    icalData: lines.join("\r\n"),
  };
}

function splitProperty(line: string): { name: string; value: string; params: Map<string, string> } | null {
  const colon = line.indexOf(":");
  if (colon <= 0) return null;
  const rawName = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const [namePart, ...paramParts] = rawName.split(";");
  if (!namePart) return null;
  const params = new Map<string, string>();
  for (const part of paramParts) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim().toUpperCase();
    let paramValue = part.slice(eq + 1).trim();
    if (paramValue.startsWith('"') && paramValue.endsWith('"') && paramValue.length >= 2) {
      paramValue = paramValue.slice(1, -1);
    }
    params.set(key, paramValue);
  }
  return { name: namePart.toUpperCase(), value, params };
}

function readTimedValue(value: string, params: Map<string, string>): TimedValue {
  const valueType = (params.get("VALUE") ?? "").toUpperCase();
  const dateOnly = valueType === "DATE" || /^\d{8}$/.test(value.trim());
  return {
    raw: value.trim(),
    tzid: params.get("TZID") ?? null,
    utc: value.trim().endsWith("Z"),
    dateOnly,
  };
}

function extractBlocks(lines: string[], component: string): string[][] {
  const blocks: string[][] = [];
  let buf: string[] | null = null;
  let depth = 0;
  for (const line of lines) {
    const begin = /^BEGIN:(.*)$/i.exec(line);
    const end = /^END:(.*)$/i.exec(line);
    if (begin) {
      const name = begin[1]!.trim().toUpperCase();
      if (buf) {
        depth += 1;
        buf.push(line);
      } else if (name === component) {
        buf = [line];
        depth = 1;
      }
    } else if (end && buf) {
      buf.push(line);
      depth -= 1;
      if (depth === 0) {
        blocks.push(buf);
        buf = null;
      }
    } else if (buf) {
      buf.push(line);
    }
  }
  return blocks;
}

function indexTimeZones(blocks: string[][]): Map<string, ZoneObservance[]> {
  const zones = new Map<string, ZoneObservance[]>();
  for (const block of blocks) {
    let tzid = "";
    const observances: ZoneObservance[] = [];
    let current: Partial<ZoneObservance> | null = null;
    const push = () => {
      if (!current) return;
      observances.push({
        offsetTo: current.offsetTo ?? 0,
        offsetFrom: current.offsetFrom ?? current.offsetTo ?? 0,
        start: current.start ?? null,
        rrule: current.rrule ?? null,
      });
      current = null;
    };
    for (const line of block) {
      const upper = line.toUpperCase();
      if (upper.startsWith("BEGIN:STANDARD") || upper.startsWith("BEGIN:DAYLIGHT")) {
        push();
        current = {};
        continue;
      }
      if (upper.startsWith("END:STANDARD") || upper.startsWith("END:DAYLIGHT")) {
        push();
        continue;
      }
      const parsed = splitProperty(line);
      if (!parsed) continue;
      if (parsed.name === "TZID" && !current) tzid = parsed.value.trim();
      if (!current) continue;
      if (parsed.name === "TZOFFSETTO") current.offsetTo = parseUtcOffset(parsed.value) ?? 0;
      if (parsed.name === "TZOFFSETFROM") current.offsetFrom = parseUtcOffset(parsed.value) ?? current.offsetTo ?? 0;
      if (parsed.name === "DTSTART") current.start = parseWall(parsed.value);
      if (parsed.name === "RRULE") current.rrule = parsed.value.trim();
    }
    push();
    if (tzid) zones.set(tzid, observances);
  }
  return zones;
}

function parseUtcOffset(value: string): number | null {
  const match = /^([+-])(\d{2})(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const sign = match[1] === "-" ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]));
}

function parseWall(value: string): WallTime | null {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?/.exec(value.trim());
  if (!match) return null;
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: match[4] ? Number(match[4]) : 0,
    minute: match[5] ? Number(match[5]) : 0,
    second: match[6] ? Number(match[6]) : 0,
  };
}

function wallToUnix(value: TimedValue, isAllDay: boolean, zones: Map<string, ZoneObservance[]>): number {
  const wall = parseWall(value.raw);
  if (!wall) return 0;
  if (isAllDay || value.dateOnly) {
    return Math.floor(new Date(wall.year, wall.month - 1, wall.day).getTime() / 1000);
  }
  if (value.utc) return Math.floor(Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) / 1000);
  const iana = value.tzid ? resolveIana(value.tzid) : null;
  if (iana) return ianaWallToUnix(wall, iana);
  if (value.tzid && zones.has(value.tzid)) return zonedWallToUnix(wall, zones.get(value.tzid)!);
  return Math.floor(new Date(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second).getTime() / 1000);
}

const WINDOWS_TIME_ZONES: Record<string, string> = {
  "central standard time": "America/Chicago",
  "eastern standard time": "America/New_York",
  "pacific standard time": "America/Los_Angeles",
  "mountain standard time": "America/Denver",
  "us mountain standard time": "America/Phoenix",
  "gmt standard time": "Europe/London",
  "utc": "UTC",
  "greenwich standard time": "Atlantic/Reykjavik",
};

function resolveIana(tzid: string): string | null {
  const named = WINDOWS_TIME_ZONES[tzid.trim().toLowerCase()] ?? tzid.trim();
  try {
    Intl.DateTimeFormat(undefined, { timeZone: named });
    return named;
  } catch {
    return null;
  }
}

function ianaWallToUnix(wall: WallTime, timeZone: string): number {
  const utcGuess = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  let utc = utcGuess - timeZoneOffsetMs(new Date(utcGuess), timeZone);
  const corrected = timeZoneOffsetMs(new Date(utc), timeZone);
  utc = utcGuess - corrected;
  return Math.floor(utc / 1000);
}

function timeZoneOffsetMs(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const map: Record<string, string> = {};
  for (const part of parts) map[part.type] = part.value;
  const hour = Number(map.hour) === 24 ? 0 : Number(map.hour);
  const asUtc = Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day), hour, Number(map.minute), Number(map.second));
  return asUtc - instant.getTime();
}

function zonedWallToUnix(wall: WallTime, observances: ZoneObservance[]): number {
  const offset = offsetForWall(wall, observances);
  return Math.floor((Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - offset * 60_000) / 1000);
}

function offsetForWall(wall: WallTime, observances: ZoneObservance[]): number {
  if (observances.length === 0) return 0;
  if (observances.length === 1 && !observances[0]!.rrule) return observances[0]!.offsetTo;
  const transitions: { utcMs: number; offsetTo: number }[] = [];
  for (const year of [wall.year - 1, wall.year, wall.year + 1]) {
    for (const observance of observances) {
      const onset = onsetInYear(observance, year);
      if (!onset) continue;
      const utcMs = Date.UTC(onset.year, onset.month - 1, onset.day, onset.hour, onset.minute, onset.second) - observance.offsetFrom * 60_000;
      transitions.push({ utcMs, offsetTo: observance.offsetTo });
    }
  }
  transitions.sort((a, b) => a.utcMs - b.utcMs);
  let offset = observances[0]!.offsetTo;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const utc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - offset * 60_000;
    let chosen = offset;
    for (const transition of transitions) {
      if (transition.utcMs <= utc) chosen = transition.offsetTo;
    }
    if (chosen === offset) break;
    offset = chosen;
  }
  return offset;
}

const WEEKDAYS: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

function onsetInYear(observance: ZoneObservance, year: number): WallTime | null {
  if (!observance.start) return null;
  if (!observance.rrule) {
    return observance.start.year === year ? observance.start : null;
  }
  const rule = new Map<string, string>();
  for (const part of observance.rrule.split(";")) {
    const [key, value] = part.split("=");
    if (key && value) rule.set(key.toUpperCase(), value.toUpperCase());
  }
  if (rule.get("FREQ") !== "YEARLY") return observance.start.year === year ? observance.start : null;
  const month = Number(rule.get("BYMONTH") ?? observance.start.month);
  const byday = rule.get("BYDAY");
  let day = observance.start.day;
  if (byday) {
    const match = /^([+-]?\d)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(byday);
    if (!match) return null;
    const nth = match[1] ? Number(match[1]) : 1;
    const weekday = WEEKDAYS[match[2]!]!;
    const resolved = nthWeekday(year, month, nth, weekday);
    if (!resolved) return null;
    day = resolved;
  }
  return { year, month, day, hour: observance.start.hour, minute: observance.start.minute, second: observance.start.second };
}

function nthWeekday(year: number, month: number, nth: number, weekday: number): number | null {
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (nth > 0) {
    const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
    const day = 1 + ((weekday - firstWeekday + 7) % 7) + (nth - 1) * 7;
    return day > daysInMonth ? null : day;
  }
  const lastWeekday = new Date(Date.UTC(year, month - 1, daysInMonth)).getUTCDay();
  const day = daysInMonth - ((lastWeekday - weekday + 7) % 7) + (nth + 1) * 7;
  return day < 1 ? null : day;
}

/** Unfold continuation lines (RFC 5545 §3.1) */
function unfoldLines(icalData: string): string[] {
  const raw = icalData.replace(/\r\n[ \t]/g, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return raw.split("\n").filter((l) => l.length > 0);
}

function formatDateTimeUTC(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function formatDateOnly(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

function escapeICalText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\n/g, "\\n");
}

function unescapeICalText(text: string): string {
  return text
    .replace(/\\n/gi, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\");
}

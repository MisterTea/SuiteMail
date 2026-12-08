import { parseICalendar } from "./icalHelper";
import type { CalendarEventData } from "./types";

export interface CalendarPreviewEvent {
  title: string;
  when: string;
  location: string | null;
  organizer: string | null;
}

function zoneLabel(date: Date): string {
  const id = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const short = new Intl.DateTimeFormat(undefined, { timeZoneName: "short" })
    .formatToParts(date)
    .find((part) => part.type === "timeZoneName")?.value;
  if (!id) return short ?? "";
  if (!short || short === id) return id;
  return `${id}, ${short}`;
}

export function formatEventWhen(event: CalendarEventData): string {
  if (!event.startTime) return "Time not specified";
  const start = new Date(event.startTime * 1000);
  const end = new Date(event.endTime * 1000);
  const date = start.toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });
  const zone = zoneLabel(start);
  if (event.isAllDay) return zone ? `${date} · All day (${zone})` : `${date} · All day`;
  const startTime = start.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const endTime = end.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const sameDay = start.toDateString() === end.toDateString();
  const span = sameDay
    ? `${date}, ${startTime} – ${endTime}`
    : `${date}, ${startTime} – ${end.toLocaleDateString(undefined, { month: "long", day: "numeric" })}, ${endTime}`;
  return zone ? `${span} (${zone})` : span;
}

export function calendarPreviewEvents(icsText: string): CalendarPreviewEvent[] {
  return parseICalendar(icsText)
    .filter((event) => event.summary || event.startTime > 0)
    .map((event) => ({
      title: event.summary?.trim() || "Untitled event",
      when: formatEventWhen(event),
      location: event.location?.trim() || null,
      organizer: event.organizerEmail?.trim() || null,
    }));
}

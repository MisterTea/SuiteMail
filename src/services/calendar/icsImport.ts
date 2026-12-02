import { cacheProviderEvent } from "./eventCreation";
import { parseICalendar } from "./icalHelper";
import { getCalendarProvider, hasCalendarSupport } from "./providerFactory";
import { CalendarEventAlreadyExists, type CalendarEventData, type CalendarInfo, type CreateEventInput } from "./types";
import { findCalendarEventByUid } from "@/services/db/calendarEvents";
import { upsertCalendar } from "@/services/db/calendars";

export const CALENDAR_UNAVAILABLE_REASON = "This account doesn’t have a calendar connected.";

export type AddToCalendarAction = "hidden" | "pending" | "enabled" | "disabled";

export function isCalendarAttachment(
  filename: string | null | undefined,
  mimeType: string | null | undefined,
): boolean {
  const mime = mimeType?.toLowerCase() ?? "";
  const name = filename?.trim().toLowerCase() ?? "";
  return mime.includes("text/calendar") || mime.includes("application/ics") || name.endsWith(".ics");
}

/** Whether the attachment card should offer Add to calendar. */
export function addToCalendarActionState(input: {
  filename: string | null;
  mimeType: string | null;
  calendarSupported: boolean | null;
}): AddToCalendarAction {
  if (!isCalendarAttachment(input.filename, input.mimeType)) return "hidden";
  if (input.calendarSupported === null) return "pending";
  return input.calendarSupported ? "enabled" : "disabled";
}

export interface AddIcsResult {
  added: number;
  skipped: number;
  summaries: string[];
}

const importedUids = new Set<string>();
const uidLocks = new Map<string, Promise<void>>();

/**
 * Add every VEVENT in an iCalendar file to the mailbox account's calendar.
 * A second add of the same UID is skipped.
 */
export async function addIcsEventsToAccount(accountId: string, icsText: string): Promise<AddIcsResult> {
  try {
    if (!await hasCalendarSupport(accountId)) throw new Error(CALENDAR_UNAVAILABLE_REASON);
    const events = parseICalendar(icsText).filter((event) => event.status !== "cancelled" && event.startTime > 0);
    if (events.length === 0) throw new Error("This calendar file has no events to add.");

    const provider = await getCalendarProvider(accountId);
    const calendars = await provider.listCalendars();
    const calendar = pickWritableCalendar(calendars);
    if (!calendar) throw new Error("This account has no calendar you can add events to.");
    const calendarId = await upsertCalendar({
      accountId,
      provider: provider.type,
      remoteId: calendar.remoteId,
      displayName: calendar.displayName,
      color: calendar.color,
      isPrimary: calendar.isPrimary,
    });

    const result: AddIcsResult = { added: 0, skipped: 0, summaries: [] };
    for (const event of events) {
      const summary = event.summary?.trim() || "Untitled event";
      const uid = event.uid?.trim() || syntheticUid(event);
      const input = toCreateInput(event, summary, uid);
      await withUidLock(`${accountId}:${uid}`, async () => {
        if (importedUids.has(`${accountId}:${uid}`)) {
          result.skipped += 1;
          return;
        }
        const existing = await findCalendarEventByUid(accountId, uid);
        if (existing) {
          result.skipped += 1;
          importedUids.add(`${accountId}:${uid}`);
          return;
        }
        try {
          const created = await provider.createEvent(calendar.remoteId, input);
          importedUids.add(`${accountId}:${uid}`);
          await cacheProviderEvent(accountId, calendarId, { ...created, uid })
            .catch((error) => console.warn("Event added; local calendar will refresh on sync", error));
          result.added += 1;
          result.summaries.push(created.summary?.trim() || summary);
        } catch (err) {
          if (err instanceof CalendarEventAlreadyExists) {
            importedUids.add(`${accountId}:${uid}`);
            if (err.event) {
              await cacheProviderEvent(accountId, calendarId, { ...err.event, uid })
                .catch((error) => console.warn("Event already on the calendar; local cache will refresh on sync", error));
            }
            result.skipped += 1;
            return;
          }
          const reason = explainCalendarError(err);
          if (result.added > 0) {
            throw new Error(`Added ${result.added} ${result.added === 1 ? "event" : "events"}, then stopped: ${reason.message}`);
          }
          throw reason;
        }
      });
    }
    return result;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Added ")) throw err;
    throw explainCalendarError(err);
  }
}

function pickWritableCalendar(calendars: CalendarInfo[]): CalendarInfo | null {
  const writable = calendars.filter((calendar) => calendar.canCreate !== false);
  return writable.find((calendar) => calendar.isPrimary) ?? writable[0] ?? null;
}

function toCreateInput(event: CalendarEventData, summary: string, uid: string): CreateEventInput {
  if (event.isAllDay) {
    const start = formatLocalDate(event.startTime);
    let end = formatLocalDate(event.endTime);
    if (end <= start) end = shiftDate(start, 1);
    return { summary, description: event.description ?? undefined, location: event.location ?? undefined, startTime: start, endTime: end, isAllDay: true, uid };
  }
  let endUnix = event.endTime;
  if (endUnix <= event.startTime) endUnix = event.startTime + 3600;
  return {
    summary,
    description: event.description ?? undefined,
    location: event.location ?? undefined,
    startTime: new Date(event.startTime * 1000).toISOString(),
    endTime: new Date(endUnix * 1000).toISOString(),
    uid,
  };
}

function formatLocalDate(unixSeconds: number): string {
  const date = new Date(unixSeconds * 1000);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function shiftDate(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, (day ?? 1) + days)).toISOString().slice(0, 10);
}

function syntheticUid(event: CalendarEventData): string {
  const raw = [event.summary ?? "", event.startTime, event.endTime, event.location ?? "", event.isAllDay ? "1" : "0"].join("\u001f");
  let hash = 5381;
  for (let i = 0; i < raw.length; i += 1) hash = Math.imul(hash, 33) ^ raw.charCodeAt(i);
  return `suitemail-${(hash >>> 0).toString(16)}@suitemail.local`;
}

function explainCalendarError(err: unknown): Error {
  if (err instanceof Error && (
    err.message === CALENDAR_UNAVAILABLE_REASON
    || err.message.startsWith("This calendar file")
    || err.message.startsWith("This account has no calendar")
    || err.message.startsWith("Added ")
  )) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (/403|insufficient permissions|insufficient authentication/i.test(message)) {
    return new Error("Calendar permission is missing. Reconnect this account to allow adding events.");
  }
  if (message.startsWith("Gmail API error:")) return new Error("Couldn’t add this event to your calendar.");
  return err instanceof Error ? err : new Error("Couldn’t add this event to your calendar.");
}

async function withUidLock(key: string, fn: () => Promise<void>): Promise<void> {
  const previous = uidLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  uidLocks.set(key, gate);
  await previous.catch(() => undefined);
  try {
    await fn();
  } finally {
    release();
    if (uidLocks.get(key) === gate) uidLocks.delete(key);
  }
}

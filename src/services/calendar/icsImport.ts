import { cacheProviderEvent } from "./eventCreation";
import { generateVEventReply, parseICalendar } from "./icalHelper";
import { getCalendarProvider, hasCalendarSupport } from "./providerFactory";
import { CalendarEventAlreadyExists, type CalendarEventData, type CalendarInfo, type CreateEventInput, type InviteResponseStatus } from "./types";
import { getAccount } from "@/services/db/accounts";
import { findCalendarEventByUid } from "@/services/db/calendarEvents";
import { upsertCalendar } from "@/services/db/calendars";
import { sendEmail } from "@/services/emailActions";
import { buildRawEmail } from "@/utils/emailBuilder";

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

export interface ImportedCalendarEvent {
  calendarId: string;
  calendarRemoteId: string;
  remoteEventId: string;
  etag: string | null;
  uid: string;
  summary: string;
  organizerEmail: string | null;
  startTime: number;
  endTime: number;
  isAllDay: boolean;
  accountEmail: string;
  accountDisplayName: string | null;
}

export interface AddIcsResult {
  added: number;
  skipped: number;
  summaries: string[];
  /** Events created by this call. Already-present events are not included. */
  created: ImportedCalendarEvent[];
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

    const account = await getAccount(accountId);
    const accountEmail = account?.email?.trim() ?? "";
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

    const result: AddIcsResult = { added: 0, skipped: 0, summaries: [], created: [] };
    for (const event of events) {
      const summary = event.summary?.trim() || "Untitled event";
      const uid = event.uid?.trim() || syntheticUid(event);
      const input = toCreateInput(event, summary, uid, accountEmail, account?.display_name ?? null);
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
          await cacheProviderEvent(accountId, calendarId, { ...created, uid, organizerEmail: input.organizerEmail ?? created.organizerEmail, attendeesJson: created.attendeesJson ?? attendeeJson(input) })
            .catch((error) => console.warn("Event added; local calendar will refresh on sync", error));
          result.added += 1;
          result.summaries.push(created.summary?.trim() || summary);
          if (accountEmail && created.remoteEventId) {
            result.created.push({
              calendarId,
              calendarRemoteId: calendar.remoteId,
              remoteEventId: created.remoteEventId,
              etag: created.etag,
              uid,
              summary: created.summary?.trim() || summary,
              organizerEmail: input.organizerEmail ?? null,
              startTime: created.startTime || event.startTime,
              endTime: created.endTime || event.endTime,
              isAllDay: event.isAllDay,
              accountEmail,
              accountDisplayName: account?.display_name ?? null,
            });
          }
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

function toCreateInput(event: CalendarEventData, summary: string, uid: string, accountEmail: string, displayName: string | null): CreateEventInput {
  const organizer = event.organizerEmail?.trim();
  const self = accountEmail
    ? [{ email: accountEmail, displayName: displayName ?? undefined, responseStatus: "needsAction" as const }]
    : undefined;
  const shared = {
    summary,
    description: event.description ?? undefined,
    location: event.location ?? undefined,
    uid,
    attendees: self,
    notifyAttendees: false as const,
    organizerEmail: organizer && organizer.toLowerCase() !== accountEmail.toLowerCase() ? organizer : undefined,
  };
  if (event.isAllDay) {
    const start = formatLocalDate(event.startTime);
    let end = formatLocalDate(event.endTime);
    if (end <= start) end = shiftDate(start, 1);
    return { ...shared, startTime: start, endTime: end, isAllDay: true };
  }
  let endUnix = event.endTime;
  if (endUnix <= event.startTime) endUnix = event.startTime + 3600;
  return {
    ...shared,
    startTime: new Date(event.startTime * 1000).toISOString(),
    endTime: new Date(endUnix * 1000).toISOString(),
  };
}

function attendeeJson(input: CreateEventInput): string | null {
  return input.attendees?.length ? JSON.stringify(input.attendees) : null;
}

/**
 * Record Yes, No, or Maybe on an event imported from an attachment.
 * Dismissing the prompt does not call this, so the attendee stays needs-action.
 * Returns whether the organizer was notified.
 */
export async function setImportedEventResponse(accountId: string, event: ImportedCalendarEvent, response: InviteResponseStatus): Promise<{ organizerNotified: boolean }> {
  const organizer = event.organizerEmail?.trim() || null;
  const notifyOrganizer = !!organizer && organizer.toLowerCase() !== event.accountEmail.toLowerCase();
  const provider = await getCalendarProvider(accountId);
  const timing = event.isAllDay
    ? { startTime: formatLocalDate(event.startTime), endTime: formatLocalDate(event.endTime), isAllDay: true }
    : { startTime: new Date(event.startTime * 1000).toISOString(), endTime: new Date(event.endTime * 1000).toISOString(), isAllDay: false };
  const result = await provider.setAttendance(event.calendarRemoteId, event.remoteEventId, {
    email: event.accountEmail,
    displayName: event.accountDisplayName ?? undefined,
    response,
    uid: event.uid,
    summary: event.summary,
    organizerEmail: organizer,
    ...timing,
    etag: event.etag,
    notifyOrganizer,
  });
  await cacheProviderEvent(accountId, event.calendarId, {
    ...result.event,
    uid: event.uid,
    summary: result.event.summary ?? event.summary,
    organizerEmail: organizer ?? result.event.organizerEmail,
    attendeesJson: JSON.stringify([{ email: event.accountEmail, displayName: event.accountDisplayName, responseStatus: response }]),
  }).catch((error) => console.warn("Response saved; local calendar will refresh on sync", error));
  if (notifyOrganizer && !result.organizerNotified && organizer) {
    await sendOrganizerReply({ accountId, event, organizerEmail: organizer, response });
    return { organizerNotified: true };
  }
  return { organizerNotified: result.organizerNotified };
}

async function sendOrganizerReply(input: {
  accountId: string;
  event: ImportedCalendarEvent;
  organizerEmail: string;
  response: InviteResponseStatus;
}): Promise<void> {
  const reply = generateVEventReply({
    uid: input.event.uid,
    summary: input.event.summary,
    organizerEmail: input.organizerEmail,
    userEmail: input.event.accountEmail,
    userDisplayName: input.event.accountDisplayName ?? undefined,
    startTime: input.event.startTime,
    endTime: input.event.endTime,
    isAllDay: input.event.isAllDay,
    responseStatus: input.response,
  });
  const bytes = new TextEncoder().encode(reply);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const word = input.response === "accepted" ? "Accepted" : input.response === "declined" ? "Declined" : "Tentative";
  const raw = buildRawEmail({
    from: input.event.accountEmail,
    to: [input.organizerEmail],
    subject: `${word}: ${input.event.summary}`,
    htmlBody: `<p>${input.event.accountDisplayName || input.event.accountEmail} has <strong>${input.response}</strong> this invitation: <em>${input.event.summary}</em>.</p>`,
    attachments: [{ filename: "invite.ics", mimeType: 'text/calendar; method=REPLY; charset="utf-8"', content: btoa(binary) }],
  });
  const sent = await sendEmail(input.accountId, raw);
  if (!sent.success) throw new Error(sent.error ?? "Couldn’t send your reply to the organizer.");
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

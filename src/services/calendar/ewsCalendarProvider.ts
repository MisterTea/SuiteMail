import { platformInvoke } from "@/platform";
import { getAccount } from "@/services/db/accounts";
import { ensureFreshToken } from "@/services/oauth/oauthTokenManager";
import type {
  AttendanceResult, AttendanceUpdate, CalendarProvider, CalendarInfo, CalendarEventData, CalendarSyncResult,
  CreateEventInput, UpdateEventInput,
} from "./types";

export class EwsCalendarProvider implements CalendarProvider {
  readonly type = "ews" as const;

  constructor(readonly accountId: string) {}

  private async call<T>(operation: string, args: Record<string, unknown> = {}): Promise<T> {
    const account = await getAccount(this.accountId);
    if (!account) throw new Error("Account not found");
    const token = await ensureFreshToken(account);
    try {
      return await platformInvoke<T>("ews_calendar", {
        ...args, operation, token, anchor: account.email,
      });
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  async listCalendars(): Promise<CalendarInfo[]> {
    const calendars = await this.call<CalendarInfo[]>("list");
    return calendars.map((calendar) => ({ ...calendar,
      canCreate: calendar.canCreate ?? calendar.isPrimary,
      canInvite: calendar.canCreate ?? calendar.isPrimary }));
  }

  async fetchEvents(calendarId: string, start: string, end: string): Promise<CalendarEventData[]> {
    try {
      return await this.call("fetch", { calendarId, start, end });
    } catch (err) {
      // CalendarView has no offset pagination. Split dense ranges to avoid losing occurrences.
      const min = Date.parse(start);
      const max = Date.parse(end);
      if (!(err instanceof Error) || !err.message.includes("EWS_CALENDAR_RANGE_FULL") || max - min <= 1000) throw err;
      const middle = new Date(Math.floor((min + max) / 2)).toISOString();
      const first = await this.fetchEvents(calendarId, start, middle);
      const second = await this.fetchEvents(calendarId, middle, end);
      return [...new Map([...first, ...second].map((event) => [event.remoteEventId, event])).values()];
    }
  }

  async setAttendance(calendarId: string, eventId: string, update: AttendanceUpdate): Promise<AttendanceResult> {
    const result = await this.call<{ organizerNotified: boolean; event: CalendarEventData | null }>("respond", {
      calendarId, eventId, etag: update.etag ?? undefined, response: update.response, notifyOrganizer: update.notifyOrganizer,
    });
    const event = result.event ?? {
      remoteEventId: eventId,
      uid: update.uid,
      etag: update.etag ?? null,
      summary: update.summary,
      description: null,
      location: null,
      startTime: Math.floor(Date.parse(update.startTime) / 1000) || 0,
      endTime: Math.floor(Date.parse(update.endTime) / 1000) || 0,
      isAllDay: update.isAllDay === true,
      status: "confirmed",
      organizerEmail: update.organizerEmail ?? null,
      attendeesJson: JSON.stringify([{ email: update.email, displayName: update.displayName, responseStatus: update.response }]),
      htmlLink: null,
      icalData: null,
    };
    return { event, organizerNotified: result.organizerNotified };
  }

  createEvent(calendarId: string, event: CreateEventInput): Promise<CalendarEventData> {
    if (event.isAllDay) {
      // EWS requires DateTime values even for whole-day events.
      event = { ...event, startTime: `${event.startTime.slice(0, 10)}T00:00:00Z`, endTime: `${event.endTime.slice(0, 10)}T00:00:00Z` };
    }
    return this.call("create", { calendarId, event });
  }

  updateEvent(calendarId: string, eventId: string, event: UpdateEventInput, etag?: string): Promise<CalendarEventData> {
    return this.call("update", { calendarId, eventId, event, etag });
  }

  deleteEvent(calendarId: string, eventId: string, etag?: string): Promise<void> {
    return this.call("delete", { calendarId, eventId, etag });
  }

  async syncEvents(calendarId: string): Promise<CalendarSyncResult> {
    // Match the CalDAV provider's bounded full refresh; the UI fetches its visible range.
    const start = new Date();
    start.setDate(start.getDate() - 90);
    const end = new Date();
    end.setFullYear(end.getFullYear() + 1);
    return {
      created: await this.fetchEvents(calendarId, start.toISOString(), end.toISOString()),
      updated: [], deletedRemoteIds: [], newSyncToken: null, newCtag: null,
    };
  }

  async testConnection(): Promise<{ success: boolean; message: string }> {
    try {
      const calendars = await this.listCalendars();
      return { success: true, message: `Connected to ${calendars.length} Exchange calendar(s).` };
    } catch (err) {
      return { success: false, message: err instanceof Error ? err.message : String(err) };
    }
  }
}

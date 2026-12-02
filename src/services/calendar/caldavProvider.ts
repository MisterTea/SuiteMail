import type { DAVClient, DAVCalendar, DAVObject } from "tsdav";
import {
  CalendarEventAlreadyExists,
  type AttendanceResult,
  type AttendanceUpdate,
  type CalendarProvider,
  type CalendarProviderType,
  type CalendarInfo,
  type CalendarEventData,
  type CalendarSyncResult,
  type CreateEventInput,
  type UpdateEventInput,
} from "./types";
import { generateVEvent, parseVEvent } from "./icalHelper";
import { getAccount } from "@/services/db/accounts";
import { platformFetch } from "@/platform";

export class CalDAVProvider implements CalendarProvider {
  readonly type: CalendarProviderType = "caldav";
  private client: DAVClient | null = null;
  private capabilities = new Map<string, { canCreate: boolean; canInvite: boolean }>();

  constructor(readonly accountId: string) {}

  private async getClient(): Promise<DAVClient> {
    if (this.client) return this.client;

    const account = await getAccount(this.accountId);
    if (!account) throw new Error("Account not found");

    const serverUrl = account.caldav_url;
    const username = account.caldav_username ?? account.email;
    const password = account.caldav_password;

    if (!serverUrl || !password) {
      throw new Error("CalDAV credentials not configured");
    }

    const { DAVClient } = await import("tsdav");
    this.client = new DAVClient({
      serverUrl,
      credentials: { username, password },
      authMethod: "Basic",
      defaultAccountType: "caldav",
    });

    await this.client.login();
    return this.client;
  }

  async listCalendars(): Promise<CalendarInfo[]> {
    const client = await this.getClient();
    const calendars = await client.fetchCalendars();

    return Promise.all(calendars.map(async (cal, index) => ({
      remoteId: cal.url,
      displayName: typeof cal.displayName === "string" ? cal.displayName : `Calendar ${index + 1}`,
      color: extractCalendarColor(cal) ?? null,
      isPrimary: index === 0,
      ...await this.getCapabilities(cal.url),
    })));
  }

  private async getCapabilities(url: string) {
    const client = await this.getClient();
    let canCreate = false;
    let canInvite = false;
    try {
      const privileges = await client.propfind({ url, depth: "0", props: { "d:current-user-privilege-set": {} } });
      canCreate = privileges.some((response) => response.ok && hasDavPrivilege(response.props, ["bind", "write", "all"]));
      const options = await platformFetch(url, { method: "OPTIONS", headers: client.authHeaders });
      canInvite = canCreate && options.ok && (options.headers.get("DAV") ?? "").split(/[,\s]+/).includes("calendar-auto-schedule");
    } catch {
      // Unknown capabilities must never be presented as invitation support.
    }
    const result = { canCreate, canInvite };
    this.capabilities.set(url, result);
    return result;
  }

  async fetchEvents(calendarRemoteId: string, timeMin: string, timeMax: string): Promise<CalendarEventData[]> {
    const client = await this.getClient();

    const objects = await client.fetchCalendarObjects({
      calendar: { url: calendarRemoteId } as DAVCalendar,
      timeRange: {
        start: timeMin,
        end: timeMax,
      },
    });

    return objects
      .filter((obj) => obj.data)
      .map((obj) => {
        const event = parseVEvent(obj.data!, obj.url);
        event.etag = obj.etag ?? null;
        return event;
      });
  }

  async createEvent(calendarRemoteId: string, event: CreateEventInput): Promise<CalendarEventData> {
    const client = await this.getClient();
    if (event.attendees?.length && event.notifyAttendees !== false) {
      const capabilities = this.capabilities.get(calendarRemoteId) ?? await this.getCapabilities(calendarRemoteId);
      if (!capabilities.canInvite) throw new Error("This calendar cannot send invitations. Choose another calendar.");
      const account = await getAccount(this.accountId);
      event = { ...event, organizerEmail: account?.email };
    }
    const uid = event.uid?.trim() || crypto.randomUUID();
    const icalData = generateVEvent(event, uid);
    const filename = `${uid.replace(/[^A-Za-z0-9._@-]+/g, "_")}.ics`;

    const response = await client.createCalendarObject({
      calendar: { url: calendarRemoteId } as DAVCalendar,
      filename,
      iCalString: icalData,
    });
    if (!response.ok) {
      if (response.status === 409 || response.status === 412) throw new CalendarEventAlreadyExists();
      throw new Error(`Calendar could not create the event (${response.status}).`);
    }

    const parsed = parseVEvent(icalData, `${calendarRemoteId}${filename}`);
    return parsed;
  }

  async setAttendance(calendarRemoteId: string, remoteEventId: string, update: AttendanceUpdate): Promise<AttendanceResult> {
    const client = await this.getClient();
    const objects = await client.fetchCalendarObjects({
      calendar: { url: calendarRemoteId } as DAVCalendar,
      objectUrls: [remoteEventId],
    });
    const existing = objects[0];
    const parsed = existing?.data ? parseVEvent(existing.data, remoteEventId) : null;
    const icalData = generateVEvent({
      summary: update.summary || parsed?.summary || "Untitled event",
      description: parsed?.description ?? undefined,
      location: parsed?.location ?? undefined,
      startTime: update.startTime,
      endTime: update.endTime,
      isAllDay: update.isAllDay,
      organizerEmail: update.organizerEmail ?? parsed?.organizerEmail ?? undefined,
      attendees: [{ email: update.email, displayName: update.displayName, responseStatus: update.response }],
      notifyAttendees: false,
    }, update.uid || parsed?.uid || undefined);
    const headers: Record<string, string> = {};
    const etag = update.etag ?? existing?.etag;
    if (etag) headers["If-Match"] = etag;
    await client.updateCalendarObject({
      calendarObject: { url: remoteEventId, data: icalData, etag: etag ?? undefined } as DAVObject,
      headers,
    });
    const event = parseVEvent(icalData, remoteEventId);
    event.etag = etag ?? null;
    // This provider stores PARTSTAT. It does not ask the server to schedule the reply.
    return { event, organizerNotified: false };
  }

  async updateEvent(
    calendarRemoteId: string,
    remoteEventId: string,
    event: UpdateEventInput,
    etag?: string,
  ): Promise<CalendarEventData> {
    const client = await this.getClient();

    // Fetch the existing object to get its current data
    const objects = await client.fetchCalendarObjects({
      calendar: { url: calendarRemoteId } as DAVCalendar,
      objectUrls: [remoteEventId],
    });

    const existing = objects[0];
    if (!existing?.data) throw new Error("Event not found on server");

    // Parse existing, merge updates, regenerate
    const parsed = parseVEvent(existing.data, remoteEventId);
    const merged: CreateEventInput = {
      summary: event.summary ?? parsed.summary ?? "",
      description: event.description ?? parsed.description ?? undefined,
      location: event.location ?? parsed.location ?? undefined,
      startTime: event.startTime ?? new Date(parsed.startTime * 1000).toISOString(),
      endTime: event.endTime ?? new Date(parsed.endTime * 1000).toISOString(),
      isAllDay: event.isAllDay ?? parsed.isAllDay,
    };

    const icalData = generateVEvent(merged, parsed.uid ?? undefined);

    const headers: Record<string, string> = {};
    if (etag) headers["If-Match"] = etag;

    await client.updateCalendarObject({
      calendarObject: {
        url: remoteEventId,
        data: icalData,
        etag: etag ?? existing.etag ?? undefined,
      } as DAVObject,
      headers,
    });

    const result = parseVEvent(icalData, remoteEventId);
    return result;
  }

  async deleteEvent(_calendarRemoteId: string, remoteEventId: string, etag?: string): Promise<void> {
    const client = await this.getClient();

    const headers: Record<string, string> = {};
    if (etag) headers["If-Match"] = etag;

    await client.deleteCalendarObject({
      calendarObject: {
        url: remoteEventId,
        etag: etag ?? undefined,
      } as DAVObject,
      headers,
    });
  }

  async syncEvents(calendarRemoteId: string, _syncToken?: string): Promise<CalendarSyncResult> {
    const client = await this.getClient();
    const created: CalendarEventData[] = [];

    // Full fetch — tsdav's syncCalendars doesn't reliably expose per-object deltas,
    // so we do a time-range fetch and let the DB upsert logic handle deduplication.
    const now = new Date();
    const timeMin = new Date(now);
    timeMin.setDate(timeMin.getDate() - 90);
    const timeMax = new Date(now);
    timeMax.setFullYear(timeMax.getFullYear() + 1);

    const objects = await client.fetchCalendarObjects({
      calendar: { url: calendarRemoteId } as DAVCalendar,
      timeRange: {
        start: timeMin.toISOString(),
        end: timeMax.toISOString(),
      },
    });

    for (const obj of objects) {
      if (obj.data) {
        const event = parseVEvent(obj.data, obj.url);
        event.etag = obj.etag ?? null;
        created.push(event);
      }
    }

    return { created, updated: [], deletedRemoteIds: [], newSyncToken: null, newCtag: null };
  }

  async testConnection(): Promise<{ success: boolean; message: string }> {
    try {
      const client = await this.getClient();
      const calendars = await client.fetchCalendars();
      return {
        success: true,
        message: `Connected — found ${calendars.length} calendar${calendars.length !== 1 ? "s" : ""}`,
      };
    } catch (err) {
      // Reset client on failure so next attempt can retry
      this.client = null;
      return { success: false, message: err instanceof Error ? err.message : "Connection failed" };
    }
  }
}

function hasDavPrivilege(value: unknown, names: string[]): boolean {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, child]) =>
    names.includes(key.split(":").pop() ?? "") || hasDavPrivilege(child, names));
}

function extractCalendarColor(cal: DAVCalendar): string | null {
  // tsdav may expose calendar-color in props
  const props = cal as unknown as Record<string, unknown>;
  if (typeof props.calendarColor === "string") return props.calendarColor;
  return null;
}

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
import { getGmailClient } from "@/services/gmail/tokenManager";
import { GmailApiError, type GmailClient } from "@/services/gmail/client";

const CALENDAR_API_BASE = "https://www.googleapis.com/calendar/v3";

interface GoogleReminder {
  method: string;
  minutes: number;
}

interface GoogleCalendarListItem {
  id: string;
  summary: string;
  backgroundColor?: string;
  primary?: boolean;
  accessRole?: string;
}

interface GoogleCalendarListResponse {
  items?: GoogleCalendarListItem[];
}

interface GoogleCalendarEvent {
  id: string;
  summary?: string;
  description?: string;
  location?: string;
  start: { dateTime?: string; date?: string; timeZone?: string };
  end: { dateTime?: string; date?: string; timeZone?: string };
  status?: string;
  organizer?: { email: string; displayName?: string };
  attendees?: { email: string; displayName?: string; responseStatus?: string }[];
  htmlLink?: string;
  iCalUID?: string;
  etag?: string;
  recurringEventId?: string;
  recurrence?: string[];
  reminders?: { useDefault: boolean; overrides?: GoogleReminder[] };
}

interface GoogleEventListResponse {
  items?: GoogleCalendarEvent[];
  nextPageToken?: string;
  nextSyncToken?: string;
}

export class GoogleCalendarProvider implements CalendarProvider {
  readonly type: CalendarProviderType = "google_api";

  constructor(readonly accountId: string) {}

  private async getClient(): Promise<GmailClient> {
    return getGmailClient(this.accountId);
  }

  async listCalendars(): Promise<CalendarInfo[]> {
    const client = await this.getClient();
    const response = await client.request<GoogleCalendarListResponse>(
      `${CALENDAR_API_BASE}/users/me/calendarList`,
    );
    return (response.items ?? []).map((cal) => ({
      remoteId: cal.id,
      displayName: cal.summary,
      color: cal.backgroundColor ?? null,
      isPrimary: !!cal.primary,
      canCreate: cal.accessRole === "owner" || cal.accessRole === "writer",
      canInvite: cal.accessRole === "owner" || cal.accessRole === "writer",
    }));
  }

  async fetchEvents(calendarRemoteId: string, timeMin: string, timeMax: string): Promise<CalendarEventData[]> {
    const client = await this.getClient();
    const params = new URLSearchParams({
      timeMin,
      timeMax,
      singleEvents: "true",
      orderBy: "startTime",
      maxResults: "250",
    });

    const encodedId = encodeURIComponent(calendarRemoteId);
    const url = `${CALENDAR_API_BASE}/calendars/${encodedId}/events?${params}`;
    const response = await client.request<GoogleEventListResponse>(url);
    return (response.items ?? []).map(mapGoogleEvent);
  }

  async createEvent(calendarRemoteId: string, event: CreateEventInput): Promise<CalendarEventData> {
    const client = await this.getClient();
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const encodedId = encodeURIComponent(calendarRemoteId);
    const notify = event.notifyAttendees !== false && (event.attendees?.length ?? 0) > 0;
    const updates = notify ? "?sendUpdates=all" : event.attendees?.length ? "?sendUpdates=none" : "";
    const url = `${CALENDAR_API_BASE}/calendars/${encodedId}/events${updates}`;

    const body: Record<string, unknown> = {
      summary: event.summary,
      description: event.description,
      location: event.location,
    };

    if (event.isAllDay) {
      body.start = { date: event.startTime.split("T")[0] };
      body.end = { date: event.endTime.split("T")[0] };
    } else {
      body.start = { dateTime: new Date(event.startTime).toISOString(), timeZone: tz };
      body.end = { dateTime: new Date(event.endTime).toISOString(), timeZone: tz };
    }

    if (event.attendees) {
      body.attendees = event.attendees;
    }
    if (event.uid) body.iCalUID = event.uid;

    try {
      const created = await client.request<GoogleCalendarEvent>(url, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return mapGoogleEvent(created);
    } catch (err) {
      if (!(event.uid && err instanceof GmailApiError && err.status === 409)) throw err;
      try {
        const existing = await client.request<GoogleEventListResponse>(
          `${CALENDAR_API_BASE}/calendars/${encodedId}/events?iCalUID=${encodeURIComponent(event.uid)}`,
        );
        const match = existing.items?.find((item) => item.status !== "cancelled") ?? existing.items?.[0];
        if (match?.start) throw new CalendarEventAlreadyExists(mapGoogleEvent(match));
      } catch (lookupErr) {
        if (lookupErr instanceof CalendarEventAlreadyExists) throw lookupErr;
      }
      throw new CalendarEventAlreadyExists();
    }
  }

  async setAttendance(calendarRemoteId: string, remoteEventId: string, update: AttendanceUpdate): Promise<AttendanceResult> {
    const client = await this.getClient();
    const url = `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarRemoteId)}/events/${encodeURIComponent(remoteEventId)}?sendUpdates=none`;
    const updated = await client.request<GoogleCalendarEvent>(url, {
      method: "PATCH",
      body: JSON.stringify({
        attendees: [{ email: update.email, displayName: update.displayName, responseStatus: update.response }],
      }),
    });
    // The imported event is owned by this mailbox, so Google would not deliver
    // responseStatus to the original organizer. The caller sends the iTIP reply.
    return { event: mapGoogleEvent(updated), organizerNotified: false };
  }

  async updateEvent(calendarRemoteId: string, remoteEventId: string, event: UpdateEventInput): Promise<CalendarEventData> {
    const client = await this.getClient();
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const encodedCalId = encodeURIComponent(calendarRemoteId);
    const encodedEventId = encodeURIComponent(remoteEventId);
    const url = `${CALENDAR_API_BASE}/calendars/${encodedCalId}/events/${encodedEventId}`;

    const body: Record<string, unknown> = {};
    if (event.summary !== undefined) body.summary = event.summary;
    if (event.description !== undefined) body.description = event.description;
    if (event.location !== undefined) body.location = event.location;

    if (event.startTime && event.endTime) {
      if (event.isAllDay) {
        body.start = { date: event.startTime.split("T")[0] };
        body.end = { date: event.endTime.split("T")[0] };
      } else {
        body.start = { dateTime: new Date(event.startTime).toISOString(), timeZone: tz };
        body.end = { dateTime: new Date(event.endTime).toISOString(), timeZone: tz };
      }
    }

    const updated = await client.request<GoogleCalendarEvent>(url, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
    return mapGoogleEvent(updated);
  }

  async deleteEvent(calendarRemoteId: string, remoteEventId: string): Promise<void> {
    const client = await this.getClient();
    const encodedCalId = encodeURIComponent(calendarRemoteId);
    const encodedEventId = encodeURIComponent(remoteEventId);
    const url = `${CALENDAR_API_BASE}/calendars/${encodedCalId}/events/${encodedEventId}`;
    await client.request(url, { method: "DELETE" });
  }

  async turnOffEmailReminders(calendarId: string, eventId: string): Promise<{ isSeries: boolean }> {
    const client = await this.getClient();
    const encodedCalendarId = encodeURIComponent(calendarId);
    const eventUrl = (id: string) => `${CALENDAR_API_BASE}/calendars/${encodedCalendarId}/events/${encodeURIComponent(id)}`;
    const occurrence = await client.request<GoogleCalendarEvent>(eventUrl(eventId));
    const url = eventUrl(occurrence.recurringEventId ?? occurrence.id);
    let event = occurrence.recurringEventId
      ? await client.request<GoogleCalendarEvent>(url)
      : occurrence;

    for (let attempt = 0; ; attempt++) {
      if (event.status === "cancelled") throw new Error("This calendar event was canceled.");
      const reminders = event.reminders?.useDefault
        ? (await client.request<{ defaultReminders?: GoogleReminder[] }>(
          `${CALENDAR_API_BASE}/users/me/calendarList/${encodedCalendarId}`,
        )).defaultReminders ?? []
        : event.reminders?.overrides ?? [];
      const remaining = reminders.filter((reminder) => reminder.method !== "email");
      const result = { isSeries: !!occurrence.recurringEventId || !!event.recurrence?.length };
      if (remaining.length === reminders.length) return result;

      try {
        await client.request(`${url}?sendUpdates=none`, {
          method: "PATCH",
          headers: event.etag ? { "If-Match": event.etag } : undefined,
          body: JSON.stringify({ reminders: { useDefault: false, overrides: remaining } }),
        });
        return result;
      } catch (error) {
        if (!(error instanceof GmailApiError) || error.status !== 412 || attempt >= 1) throw error;
        event = await client.request<GoogleCalendarEvent>(url);
      }
    }
  }

  async syncEvents(calendarRemoteId: string, syncToken?: string): Promise<CalendarSyncResult> {
    const client = await this.getClient();
    const encodedId = encodeURIComponent(calendarRemoteId);
    const created: CalendarEventData[] = [];
    const updated: CalendarEventData[] = [];
    const deletedRemoteIds: string[] = [];

    let pageToken: string | undefined;
    let nextSyncToken: string | null = null;

    do {
      const params = new URLSearchParams({ maxResults: "250" });
      if (syncToken) {
        params.set("syncToken", syncToken);
      } else {
        // Initial sync: fetch last 90 days to 365 days forward
        const timeMin = new Date();
        timeMin.setDate(timeMin.getDate() - 90);
        params.set("timeMin", timeMin.toISOString());
        const timeMax = new Date();
        timeMax.setFullYear(timeMax.getFullYear() + 1);
        params.set("timeMax", timeMax.toISOString());
        params.set("singleEvents", "true");
      }
      if (pageToken) params.set("pageToken", pageToken);

      const url = `${CALENDAR_API_BASE}/calendars/${encodedId}/events?${params}`;

      let response: GoogleEventListResponse;
      try {
        response = await client.request<GoogleEventListResponse>(url);
      } catch (err) {
        const message = err instanceof Error ? err.message : "";
        if (message.includes("410") || message.includes("sync token")) {
          // Sync token expired — caller should do full sync
          return { created: [], updated: [], deletedRemoteIds: [], newSyncToken: null, newCtag: null };
        }
        throw err;
      }

      for (const item of response.items ?? []) {
        if (item.status === "cancelled") {
          deletedRemoteIds.push(item.id);
        } else {
          const eventData = mapGoogleEvent(item);
          // For sync, we put everything in "created" (upsert logic handles deduplication)
          created.push(eventData);
        }
      }

      pageToken = response.nextPageToken;
      if (response.nextSyncToken) {
        nextSyncToken = response.nextSyncToken;
      }
    } while (pageToken);

    return { created, updated, deletedRemoteIds, newSyncToken: nextSyncToken, newCtag: null };
  }

  async testConnection(): Promise<{ success: boolean; message: string }> {
    try {
      await this.listCalendars();
      return { success: true, message: "Connected to Google Calendar" };
    } catch (err) {
      return { success: false, message: err instanceof Error ? err.message : "Connection failed" };
    }
  }
}

function mapGoogleEvent(event: GoogleCalendarEvent): CalendarEventData {
  const isAllDay = !!event.start.date;
  const startTime = event.start.dateTime
    ? Math.floor(new Date(event.start.dateTime).getTime() / 1000)
    : Math.floor(new Date(event.start.date + "T00:00:00").getTime() / 1000);
  const endTime = event.end.dateTime
    ? Math.floor(new Date(event.end.dateTime).getTime() / 1000)
    : Math.floor(new Date(event.end.date + "T23:59:59").getTime() / 1000);

  return {
    remoteEventId: event.id,
    uid: event.iCalUID ?? null,
    etag: event.etag ?? null,
    summary: event.summary ?? null,
    description: event.description ?? null,
    location: event.location ?? null,
    startTime,
    endTime,
    isAllDay,
    status: event.status ?? "confirmed",
    organizerEmail: event.organizer?.email ?? null,
    attendeesJson: event.attendees ? JSON.stringify(event.attendees) : null,
    htmlLink: event.htmlLink ?? null,
    icalData: null,
  };
}

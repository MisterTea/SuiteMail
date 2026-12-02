export type CalendarProviderType = "google_api" | "caldav" | "ews";

export interface CalendarInfo {
  remoteId: string;
  displayName: string;
  color: string | null;
  isPrimary: boolean;
  canCreate?: boolean;
  canInvite?: boolean;
}

export interface CalendarEventData {
  remoteEventId: string;
  uid: string | null;
  etag: string | null;
  summary: string | null;
  description: string | null;
  location: string | null;
  startTime: number;
  endTime: number;
  isAllDay: boolean;
  status: string;
  organizerEmail: string | null;
  attendeesJson: string | null;
  htmlLink: string | null;
  icalData: string | null;
}

export interface EventAttendeeInput {
  email: string;
  displayName?: string;
  responseStatus?: InviteResponseStatus | "needsAction";
}

export interface CreateEventInput {
  summary: string;
  description?: string;
  location?: string;
  startTime: string; // ISO 8601
  endTime: string;   // ISO 8601
  isAllDay?: boolean;
  attendees?: EventAttendeeInput[];
  organizerEmail?: string;
  /** When false, attendees are stored without sending invitations. Defaults to notifying when attendees are present. */
  notifyAttendees?: boolean;
  /** RFC 5545 UID. Providers reuse it so importing the same event does not create a second copy. */
  uid?: string;
}

export interface UpdateEventInput {
  summary?: string;
  description?: string;
  location?: string;
  startTime?: string;
  endTime?: string;
  isAllDay?: boolean;
}

/** Record this mailbox's attendance on an event it already has. */
export interface AttendanceUpdate {
  email: string;
  displayName?: string;
  response: InviteResponseStatus;
  uid: string;
  summary: string;
  organizerEmail?: string | null;
  startTime: string;
  endTime: string;
  isAllDay?: boolean;
  etag?: string | null;
  /** Ask the backend to deliver its native reply when it has one. */
  notifyOrganizer: boolean;
}

export interface AttendanceResult {
  event: CalendarEventData;
  /** True when the backend already delivered the reply to the organizer. */
  organizerNotified: boolean;
}

export interface CalendarSyncResult {
  created: CalendarEventData[];
  updated: CalendarEventData[];
  deletedRemoteIds: string[];
  newSyncToken: string | null;
  newCtag: string | null;
}

export interface CalendarProvider {
  readonly accountId: string;
  readonly type: CalendarProviderType;

  listCalendars(): Promise<CalendarInfo[]>;

  fetchEvents(calendarRemoteId: string, timeMin: string, timeMax: string): Promise<CalendarEventData[]>;
  createEvent(calendarRemoteId: string, event: CreateEventInput): Promise<CalendarEventData>;
  updateEvent(calendarRemoteId: string, remoteEventId: string, event: UpdateEventInput, etag?: string): Promise<CalendarEventData>;
  setAttendance(calendarRemoteId: string, remoteEventId: string, update: AttendanceUpdate): Promise<AttendanceResult>;
  deleteEvent(calendarRemoteId: string, remoteEventId: string, etag?: string): Promise<void>;

  syncEvents(calendarRemoteId: string, syncToken?: string): Promise<CalendarSyncResult>;

  testConnection(): Promise<{ success: boolean; message: string }>;
}

/** The calendar already has an event with this UID. `event` is the existing copy when the provider returned it. */
export class CalendarEventAlreadyExists extends Error {
  readonly event?: CalendarEventData;

  constructor(event?: CalendarEventData) {
    super("This event is already on the calendar.");
    this.name = "CalendarEventAlreadyExists";
    this.event = event;
  }
}

export type InviteResponseStatus = "accepted" | "declined" | "tentative";

export interface EventReplyInput {
  uid: string;
  summary: string;
  organizerEmail: string;
  userEmail: string;
  userDisplayName?: string;
  startTime?: number | string | null;
  endTime?: number | string | null;
  isAllDay?: boolean;
  responseStatus: InviteResponseStatus;
  comment?: string;
}

export interface InviteDetails {
  uid: string;
  summary: string;
  description: string | null;
  location: string | null;
  startTime: number;
  endTime: number;
  isAllDay: boolean;
  status: string;
  organizerEmail: string | null;
  attendees: Array<{ email: string; displayName?: string; responseStatus?: string }>;
  icalData: string;
  method?: string;
}

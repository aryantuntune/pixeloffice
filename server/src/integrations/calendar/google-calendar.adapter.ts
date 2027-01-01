// ---------------------------------------------------------------------------
// GoogleCalendarAdapter — real CalendarAdapter backed by the Google Calendar
// API (events.list on the user's primary calendar). Plain `fetch`, no SDK.
//
// DESIGN (see docs/google-workspace-integration.md):
//   * The CalendarAdapter interface is SYNCHRONOUS (getCurrentMeeting /
//     getUpcomingMeetings). Google is async, so this adapter owns a BACKGROUND
//     refresh loop: it polls per connected user on an interval and answers
//     queries from an in-memory CACHE. The room tick stays untouched — start()
//     and stop() own the loop explicitly.
//   * Per-user access tokens are minted from the stored refresh token
//     (grant_type=refresh_token) and cached until ~60s before expiry.
//   * On `invalid_grant` the user's stored grant is deleted (disconnected); the
//     status endpoint then reflects connected:false.
//   * Integrations are OPTIONAL: a failed/incomplete sweep is unknown, not
//     evidence of an empty calendar. Only complete snapshots drive Join/presence.
//
// PRIVACY (no-surveillance constitution): we read ONLY the user's own primary
// calendar — exactly the title / start / end / busy-or-free / Meet link the
// presence product displays. We do NOT persist event bodies or attendee lists;
// the cache holds only the mapped MeetingInfo the UI shows. With
// GOOGLE_CAL_TITLES=false, titles are never even kept ("Busy").
//
// ENDPOINT BASES are env-overridable so a local stub can stand in for Google:
//   GOOGLE_TOKEN_BASE (default https://oauth2.googleapis.com)
//   GOOGLE_API_BASE   (default https://www.googleapis.com)
// ---------------------------------------------------------------------------

import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { MeetingInfo } from "@pixeloffice/shared";
import type { CalendarAdapter, CalendarFreshness, CurrentCalendar, LinkedOccurrence, UpcomingCalendar } from "./calendar-adapter";
import type {
  GoogleTokenRecord,
  GoogleTokenStore,
} from "../../auth/google-token.store";
import type { FetchLike } from "../../auth/oauth-provider";

const DEFAULT_TOKEN_BASE = "https://oauth2.googleapis.com";
const DEFAULT_API_BASE = "https://www.googleapis.com";
const CAL_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events.readonly",
  "https://www.googleapis.com/auth/calendar.events.owned",
] as const;

/** Default poll cadence (ms) — 1–2 req/user/min, far under quota. */
const DEFAULT_POLL_MS = 45_000;
/** Forward window for "upcoming" meetings. */
const DEFAULT_WINDOW_MS = 12 * 60 * 60 * 1000; // ~12h
/** Per-request network timeout. */
const REQUEST_TIMEOUT_MS = 5_000;
/** A page limit and total deadline bound the whole provider sweep, including
 * store reads, one forced token refresh and response body parsing. */
const MAX_EVENT_PAGES = 10;
const EVENTS_PER_PAGE = 50;
const SWEEP_TIMEOUT_MS = 15_000;
const MAX_PAGE_TOKEN = 2048;
const MAX_FRESH_MS = 120_000;
/** Refresh the access token this long before it actually expires. */
const TOKEN_SKEW_MS = 60_000;

export interface GoogleCalendarConfig {
  clientId: string;
  clientSecret: string;
  /** Override https://oauth2.googleapis.com (refresh-token mint). */
  tokenBase?: string;
  /** Override https://www.googleapis.com (events.list). */
  apiBase?: string;
  /** Poll interval in ms (env GOOGLE_CAL_POLL_MS). Default 45000. */
  pollIntervalMs?: number;
  /** When false, titles are replaced with "Busy" (env GOOGLE_CAL_TITLES=false). */
  includeTitles?: boolean;
  /** Forward window for upcoming meetings (ms). Default ~12h. */
  windowMs?: number;
  /** Injectable clock (tests). Defaults to Date.now. */
  now?: () => number;
  /** Injectable warn sink (tests). Defaults to console.warn. */
  warn?: (msg: string) => void;
}

/** Cached, minted access token for a single user. */
interface AccessToken {
  token: string;
  expiresAtMs: number;
  grant: string;
}

interface CompleteSnapshot {
  meetings: MeetingInfo[];
  grant: string;
  windowStart: number;
  windowEnd: number;
  freshUntilWall: number;
  freshUntilMono: number;
}
interface Sweep {
  control: CalendarDeadline;
  grant?: string;
  promise: Promise<void>;
}
interface Poll {
  control: CalendarDeadline;
  promise: Promise<void>;
}

// Both native fetch and mocks may delay or ignore AbortSignal. Bound the
// observed operation and consume its eventual rejection without letting it
// commit a stale result to the adapter.
class CalendarTimeout extends Error {}
function abortable<T>(signal: AbortSignal, operation: () => Promise<T> | T): Promise<T> {
  if (signal.aborted) return Promise.reject(new CalendarTimeout());
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", aborted);
    const aborted = () => { cleanup(); reject(new CalendarTimeout()); };
    signal.addEventListener("abort", aborted, { once: true });
    try {
      Promise.resolve(operation()).then(value => {
        cleanup();
        if (signal.aborted) reject(new CalendarTimeout());
        else resolve(value);
      }, error => { cleanup(); reject(error); });
    } catch (error) { cleanup(); reject(error); }
  });
}
class CalendarDeadline {
  readonly controller = new AbortController();
  readonly start = performance.now();
  private readonly end: number;
  private readonly timer: ReturnType<typeof setTimeout>;
  // Operations within a census or a sweep are sequential. The caller's
  // deadline may expire while the last underlying I/O is still outstanding.
  // Keep that real receipt for the scheduler, including nested HTTP bodies.
  private outstanding?: Promise<unknown>;
  constructor(ms: number, private readonly parent?: CalendarDeadline) {
    this.end = this.start + ms;
    this.timer = setTimeout(() => this.cancel(), ms);
  }
  get signal(): AbortSignal { return this.controller.signal; }
  check(): void {
    if (performance.now() >= this.end) this.cancel();
    if (this.signal.aborted) throw new CalendarTimeout();
  }
  async wait<T>(operation: () => Promise<T> | T): Promise<T> {
    this.check();
    const result = await abortable(this.signal, () => {
      const pending = Promise.resolve(operation());
      (this.parent ?? this).outstanding = pending;
      return pending;
    });
    this.check();
    return result;
  }
  async settled(): Promise<void> {
    // wait() owns the success/failure. We only need the underlying settlement.
    try { await this.outstanding; } catch { /* observed above */ }
  }
  cancel(): void { this.controller.abort(); this.close(); }
  close(): void { clearTimeout(this.timer); }
}

function grantIdentity(grant: GoogleTokenRecord): string {
  return createHash("sha256").update(JSON.stringify([
    grant.refreshToken, grant.connectedAtMs, grant.scope, grant.email,
  ])).digest("hex");
}

// --- Minimal shapes of the Google Calendar event resource we consume --------
interface GEventDateTime {
  dateTime?: string; // RFC3339 — present for timed events
  date?: string; // YYYY-MM-DD — present for ALL-DAY events
}
interface GEventAttendee {
  email?: string;
  resource?: boolean;
  self?: boolean;
  responseStatus?: string; // "declined" | "accepted" | ...
}
interface GEventEntryPoint {
  entryPointType?: string; // "video" | "phone" | ...
  uri?: string;
}
interface GEvent {
  location?: string;
  extendedProperties?: { shared?: { pixelOfficeFloorId?: string; pixelOfficeRef?: string } };
  id?: string;
  iCalUID?: string;
  recurringEventId?: string;
  originalStartTime?: GEventDateTime;
  status?: string; // "cancelled" | "confirmed" | ...
  summary?: string;
  start?: GEventDateTime;
  end?: GEventDateTime;
  transparency?: string; // "transparent" => free/not-busy
  attendees?: GEventAttendee[];
  hangoutLink?: string;
  conferenceData?: { entryPoints?: GEventEntryPoint[] };
}

interface Occurrence {
  marker: string;
  uid?: string;
  location: string;
  floorId?: string;
}

interface OfficeBinding {
  organizer: string;
  grant: string;
  eventId: string;
  occurrence: Occurrence;
}

/** The scheduler creates only a single timed occurrence. Recurring copies,
 * even with an identical iCalUID, need independent personal presentation. */
function occurrenceOf(event: GEvent): Occurrence | undefined {
  const shared = event.extendedProperties?.shared;
  const marker = shared?.pixelOfficeRef;
  if (event.status !== "confirmed" || event.recurringEventId !== undefined || event.originalStartTime !== undefined ||
      typeof marker !== "string" || !/^[a-f0-9-]{36}$/.test(marker) ||
      typeof event.location !== "string" || !event.location.startsWith("PixelOffice") ||
      (event.iCalUID !== undefined && (typeof event.iCalUID !== "string" || !event.iCalUID)) ||
      (shared?.pixelOfficeFloorId !== undefined && typeof shared.pixelOfficeFloorId !== "string")) return;
  return { marker, uid: event.iCalUID, location: event.location, floorId: shared?.pixelOfficeFloorId };
}
interface GEventsListResponse {
  kind?: unknown;
  items?: unknown;
  nextPageToken?: unknown;
}

export interface GoogleCreateMeetingInput {
  organizerUserId: string;
  /** Internal reference for the lifetime of this one local event. Never sent. */
  officeMeeting?: MeetingInfo;
  title: string;
  startTime: number;
  endTime: number;
  roomName: string;
  roomFloorId?: string;
  /** Resolve a single address snapshot after credential preparation. */
  resolveAttendeeEmails(): Promise<readonly string[]>;
  roomEmail?: string;
}

export class GoogleCalendarAdapter implements CalendarAdapter {
  private readonly tokenBase: string;
  private readonly apiBase: string;
  private readonly pollIntervalMs: number;
  private readonly includeTitles: boolean;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly warn: (msg: string) => void;

  /** Per-user mapped-meeting cache (what the UI shows — no raw event bodies). */
  private readonly cache = new Map<string, CompleteSnapshot>();
  // These records expire with the original local event and the mapped
  // snapshot. Neither can be recovered by matching a title or an address.
  private readonly officeBindings = new WeakMap<MeetingInfo, OfficeBinding>();
  private readonly occurrences = new WeakMap<MeetingInfo, Occurrence>();
  private readonly connected = new Map<string, string>();
  private readonly unknown = new Set<string>();
  private readonly sweeps = new Map<string, Sweep>();
  private manualPoll?: Poll;
  private latestCensus?: symbol;
  /** Absence is evidence only after a successful, still-fresh store census. */
  private censusUntilMono = 0;
  /** Per-user minted access tokens. */
  private readonly accessTokens = new Map<string, AccessToken>();
  private readonly writes = new Map<string, Set<CalendarDeadline>>();
  private schedule: { generation: symbol; timer: ReturnType<typeof setInterval> } | null = null;
  private scheduledRound?: CalendarDeadline;

  constructor(
    private readonly config: GoogleCalendarConfig,
    private readonly tokens: GoogleTokenStore,
    private readonly fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
  ) {
    this.tokenBase = (config.tokenBase ?? DEFAULT_TOKEN_BASE).replace(/\/+$/, "");
    this.apiBase = (config.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, "");
    const cadence = config.pollIntervalMs ?? DEFAULT_POLL_MS;
    this.pollIntervalMs = Number.isSafeInteger(cadence) && cadence > 0 ? cadence : DEFAULT_POLL_MS;
    this.includeTitles = config.includeTitles ?? true;
    this.windowMs = config.windowMs ?? DEFAULT_WINDOW_MS;
    this.now = config.now ?? (() => Date.now());
    this.warn = config.warn ?? ((m) => console.warn(m));
  }

  // --- CalendarAdapter (synchronous cache reads) ---------------------------

  private freshnessMs(): number {
    return Math.min(MAX_FRESH_MS, Math.max(SWEEP_TIMEOUT_MS, this.pollIntervalMs * 2));
  }

  calendarFreshness(userId: string, nowMs: number): CalendarFreshness {
    if (this.unknown.has(userId)) return "unknown";
    const grant = this.connected.get(userId);
    if (!grant) return performance.now() < this.censusUntilMono ? "unconnected" : "unknown";
    const snapshot = this.cache.get(userId);
    return snapshot && snapshot.grant === grant && nowMs >= snapshot.windowStart &&
      nowMs < snapshot.windowEnd && nowMs < snapshot.freshUntilWall &&
      performance.now() < snapshot.freshUntilMono ? "fresh" : "unknown";
  }

  readCurrentMeeting(userId: string, nowMs: number): CurrentCalendar {
    const freshness = this.calendarFreshness(userId, nowMs);
    if (freshness !== "fresh") return { meeting: null, freshness };
    let best: MeetingInfo | null = null;
    for (const m of this.cache.get(userId)!.meetings) {
      if (m.startTime <= nowMs && nowMs < m.endTime) {
        if (best === null || m.startTime > best.startTime) best = m;
      }
    }
    return { meeting: best, freshness };
  }

  getCurrentMeeting(userId: string, nowMs: number): MeetingInfo | null {
    return this.readCurrentMeeting(userId, nowMs).meeting;
  }

  readUpcomingMeetings(userId: string, nowMs: number): UpcomingCalendar {
    const freshness = this.calendarFreshness(userId, nowMs);
    const meetings = freshness === "fresh" ? this.cache.get(userId)!.meetings
      .filter(m => m.startTime > nowMs).sort((a, b) => a.startTime - b.startTime) : [];
    return { meetings, freshness };
  }

  getUpcomingMeetings(userId: string, nowMs: number): MeetingInfo[] {
    return this.readUpcomingMeetings(userId, nowMs).meetings;
  }

  linkedOccurrence(local: MeetingInfo, userId: string, nowMs: number): LinkedOccurrence | undefined {
    const binding = this.officeBindings.get(local);
    if (!binding || local.endTime <= nowMs || this.connected.get(binding.organizer) !== binding.grant ||
        this.calendarFreshness(binding.organizer, nowMs) !== "fresh") return;
    const personal = this.cache.get(binding.organizer)!.meetings.find(m => m.id === binding.eventId);
    if (!personal || personal.startTime !== local.startTime || personal.endTime !== local.endTime ||
        (this.includeTitles && personal.title !== local.title)) return;
    const proof = this.occurrences.get(personal);
    if (!proof || proof.marker !== binding.occurrence.marker || proof.uid !== binding.occurrence.uid ||
        proof.location !== binding.occurrence.location || proof.floorId !== binding.occurrence.floorId) return;
    // Only the organizer's own proven copy may be collapsed. Another
    // calendar reader can still have an independent personal event.
    return {
      ...(personal.meetLink && { meetLink: personal.meetLink }),
      ...(userId === binding.organizer && { personalId: personal.id }),
    };
  }

  async createMeeting(input: GoogleCreateMeetingInput): Promise<MeetingInfo> {
    if (!(input.endTime > input.startTime)) {
      throw new Error("endTime must be after startTime");
    }
    const userId = input.organizerUserId;
    const control = new CalendarDeadline(SWEEP_TIMEOUT_MS);
    const writes = this.writes.get(userId) ?? new Set<CalendarDeadline>();
    writes.add(control);
    this.writes.set(userId, writes);
    try {
      return await this.insertMeeting(input, control);
    } finally {
      control.close();
      writes.delete(control);
      if (!writes.size && this.writes.get(userId) === writes) this.writes.delete(userId);
    }
  }

  private async checkWriteGrant(userId: string, expected: string, control: CalendarDeadline) {
    const latest = await this.readGrant(userId, control);
    control.check();
    if (!latest || grantIdentity(latest) !== expected || this.connected.get(userId) !== expected) {
      if (this.connected.get(userId) === expected) {
        if (latest) this.noteGrant(userId, latest);
        else this.forget(userId);
      }
      throw new ChangedGrantError();
    }
  }

  private async insertMeeting(input: GoogleCreateMeetingInput, control: CalendarDeadline): Promise<MeetingInfo> {
    const { organizerUserId: userId, officeMeeting: local } = input;
    const access = await this.accessTokenFor(userId, false, undefined, undefined, control);
    const params = new URLSearchParams({
      conferenceDataVersion: "1",
      sendUpdates: "all",
    });
    const roomEmail = input.roomEmail?.trim().toLowerCase();
    // Resolve the address snapshot once. Recheck the actual grant after the
    // lookup so a retired organizer cannot send using a cached bearer.
    const emails = await control.wait(input.resolveAttendeeEmails);
    const addresses = new Set(emails.map((email) => email.trim().toLowerCase()));
    const attendees = [...addresses]
      .filter((email) => email && email !== roomEmail)
      .map<{ email: string; resource?: true }>((email) => ({ email }));
    if (roomEmail) attendees.push({ email: roomEmail, resource: true });
    const requestId = `pixeloffice-${randomUUID()}`;
    const marker = local ? randomUUID() : undefined;
    const location = input.roomName ? `PixelOffice - ${input.roomName}` : "PixelOffice";
    const shared = {
      ...(input.roomFloorId && { pixelOfficeFloorId: input.roomFloorId }),
      ...(marker && { pixelOfficeRef: marker }),
    };
    await this.checkWriteGrant(userId, access.grant, control);
    const res = await this.requestJson(
      `${this.apiBase}/calendar/v3/calendars/primary/events?${params.toString()}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${access.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          summary: input.title,
          location,
          ...(Object.keys(shared).length && { extendedProperties: { shared } }),
          start: { dateTime: new Date(input.startTime).toISOString() },
          end: { dateTime: new Date(input.endTime).toISOString() },
          ...(attendees.length > 0 ? { attendees } : {}),
          conferenceData: {
            createRequest: {
              requestId,
              conferenceSolutionKey: { type: "hangoutsMeet" },
            },
          },
        }),
      }, control,
    );
    if (!res.ok) {
      throw new Error(`events.insert failed (${res.status})`);
    }
    // A request already in flight can have an uncertain outcome. Do not
    // retry it or publish a receipt after the organizer's grant has changed.
    await this.checkWriteGrant(userId, access.grant, control);
    const ev = res.body as GEvent;
    if (!ev || typeof ev.id !== "string" || ev.id.length > 1024 || !/^[!-~]+$/.test(ev.id) ||
        ev.status === "cancelled" || ev.transparency === "transparent" ||
        ev.attendees?.some(a => a.self && a.responseStatus === "declined")) {
      throw new Error("Calendar creation was not confirmed");
    }
    // An omitted bound can describe the original request in a personal
    // receipt. A malformed supplied bound cannot confirm that occurrence.
    const startTime = ev.start?.dateTime === undefined ? input.startTime : Date.parse(ev.start.dateTime);
    const endTime = ev.end?.dateTime === undefined ? input.endTime : Date.parse(ev.end.dateTime);
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime) {
      throw new Error("Calendar creation returned invalid times");
    }
    const meeting: MeetingInfo = {
      id: ev.id,
      title: this.includeTitles ? (ev.summary ?? input.title) : "Busy",
      startTime, endTime,
      participantIds: [input.organizerUserId],
      audience: { kind: "personal-calendar" },
      roomName: "",
      ...(extractMeetLink(ev) ? { meetLink: extractMeetLink(ev)! } : {}),
    };
    const occurrence = occurrenceOf(ev);
    if (occurrence) this.occurrences.set(meeting, occurrence);
    const confirmed = local && occurrence && occurrence.marker === marker && occurrence.location === location &&
      occurrence.floorId === input.roomFloorId && ev.summary === local.title &&
      ev.start?.dateTime && ev.end?.dateTime && startTime === local.startTime && endTime === local.endTime;
    if (confirmed) {
      this.officeBindings.set(local, { organizer: userId, grant: access.grant, eventId: meeting.id, occurrence });
    }
    // A confirmed insert is not a complete calendar read. Update only an
    // existing fresh snapshot of the same observed grant; never certify an
    // otherwise unknown/partial calendar from this single event.
    const cached = this.cache.get(input.organizerUserId);
    if (cached && cached.grant === access.grant &&
        this.calendarFreshness(input.organizerUserId, this.now()) === "fresh") {
      cached.meetings = [...cached.meetings.filter(m => m.id !== meeting.id), meeting];
    }
    // The personal copy can keep its own link. Only an exact receipt may
    // contribute an external link to the scheduler's local response.
    if (local && !confirmed) {
      const { meetLink: _personalLink, ...unlinked } = meeting;
      return unlinked;
    }
    return meeting;
  }

  // --- Background refresh loop --------------------------------------------

  /** Start the per-user poll loop. Idempotent; attempt an immediate round. */
  start(): void {
    if (this.schedule) return;
    const generation = Symbol();
    const timer = setInterval(() => {
      void this.poll(generation);
    }, this.pollIntervalMs);
    // Install the schedule before dispatching: the token census can yield or
    // synchronously cause a lifecycle change. Do not keep the process alive
    // solely for the calendar poll.
    this.schedule = { generation, timer };
    if (typeof timer.unref === "function") timer.unref();
    void this.poll(generation);
  }

  /** Retire the schedule and any unpublished results. An outstanding
   * scheduled round keeps its reservation until its actual I/O settles. */
  stop(): void {
    const schedule = this.schedule;
    this.schedule = null;
    if (schedule) clearInterval(schedule.timer);
    this.latestCensus = undefined;
    this.censusUntilMono = 0;
    this.scheduledRound?.cancel();
    this.manualPoll?.control.cancel();
    this.manualPoll = undefined;
    for (const writes of this.writes.values()) for (const write of writes) write.cancel();
    this.writes.clear();
    for (const [userId, sweep] of this.sweeps) {
      sweep.control.cancel();
      this.unknown.add(userId);
    }
    this.sweeps.clear();
    for (const userId of this.connected.keys()) this.unknown.add(userId);
  }

  private async poll(generation: symbol): Promise<void> {
    if (this.schedule?.generation !== generation || this.scheduledRound || this.manualPoll) return;
    // Install the reservation before even a synchronous, reentrant store call.
    // A timeout retires the result, but cannot cancel an in-flight store read.
    const owner = this.scheduledRound = new CalendarDeadline(REQUEST_TIMEOUT_MS);
    try {
      await this.runPoll(owner, true);
    } catch {
      if (this.schedule?.generation === generation && this.scheduledRound === owner) this.report("[google-calendar] scheduled refresh unavailable");
    } finally {
      owner.close();
      await owner.settled();
      if (this.scheduledRound === owner) this.scheduledRound = undefined;
    }
  }

  private report(message: string): void {
    // An optional diagnostic cannot block the scheduler or reject a refresh.
    try { void Promise.resolve(this.warn(message)).catch(() => {}); }
    catch { /* ignore a failed diagnostic */ }
  }

  /** The local connect/disconnect path calls this before replacing a grant. */
  invalidateGrant(userId: string): void {
    this.forget(userId, true);
    this.unknown.add(userId);
  }

  private forget(userId: string, cancelSweep = false): void {
    this.connected.delete(userId);
    this.unknown.delete(userId);
    this.cache.delete(userId);
    this.accessTokens.delete(userId);
    this.writes.get(userId)?.forEach(write => write.cancel());
    this.writes.delete(userId);
    if (cancelSweep) {
      this.sweeps.get(userId)?.control.cancel();
      this.sweeps.delete(userId);
    }
  }

  private noteGrant(userId: string, grant: GoogleTokenRecord): string {
    const identity = grantIdentity(grant);
    if (this.connected.get(userId) !== identity) {
      // Never retain the prior account's snapshot or cached bearer on a
      // visibly changed grant. Full atomic grant CAS is a separate lifecycle.
      this.cache.delete(userId);
      this.accessTokens.delete(userId);
      this.unknown.add(userId);
      this.connected.set(userId, identity);
    }
    return identity;
  }

  /** Explicit refreshes coalesce with one another, independently of a
   * scheduled round. A newer census supersedes a still-pending older one. */
  refreshAll(): Promise<void> {
    if (this.manualPoll) return this.manualPoll.promise;
    const poll: Poll = { control: new CalendarDeadline(REQUEST_TIMEOUT_MS), promise: Promise.resolve() };
    this.manualPoll = poll;
    poll.promise = this.runPoll(poll.control).finally(() => {
      poll.control.close();
      if (this.manualPoll === poll) this.manualPoll = undefined;
    });
    return poll.promise;
  }

  private async runPoll(control: CalendarDeadline, scheduled = false): Promise<void> {
    const census = this.latestCensus = Symbol();
    let userIds: string[];
    try {
      userIds = await control.wait(() => this.tokens.connectedUserIds());
      if (!Array.isArray(userIds) || userIds.some(id => typeof id !== "string" || !id)) throw Error();
    } catch {
      if (this.latestCensus === census) {
        this.censusUntilMono = 0;
        for (const userId of this.connected.keys()) this.unknown.add(userId);
        this.report("[google-calendar] connected user lookup unavailable");
      }
      return;
    } finally { control.close(); }
    if (this.latestCensus !== census) return;
    const live = new Set(userIds);
    // Connected IDs later in a sequential poll have no complete snapshot yet;
    // never label them free merely because their first sweep has not started.
    for (const userId of live) if (!this.connected.has(userId)) this.unknown.add(userId);
    const known = new Set([...this.connected.keys(), ...this.unknown, ...this.accessTokens.keys(), ...this.sweeps.keys()]);
    for (const cached of known) if (!live.has(cached)) this.forget(cached, true);
    // Do not treat an unseen identity as disconnected while the catalogue
    // was never read, is unavailable, or its absence evidence has expired.
    this.censusUntilMono = control.start + this.freshnessMs();
    for (const userId of live) {
      if (this.latestCensus !== census) return;
      const sweep = this.userSweep(userId);
      try { await sweep.promise; }
      finally {
        // Do not keep issuing store work against a silent connection. Manual
        // waiters still return at the sweep deadline, even if I/O ignores abort.
        if (scheduled) await sweep.control.settled();
      }
    }
  }

  refreshUser(userId: string): Promise<void> {
    return this.userSweep(userId).promise;
  }

  private userSweep(userId: string): Sweep {
    const existing = this.sweeps.get(userId);
    if (existing) return existing;
    const sweep: Sweep = { control: new CalendarDeadline(SWEEP_TIMEOUT_MS), promise: Promise.resolve() };
    this.sweeps.set(userId, sweep);
    if (!this.connected.has(userId)) this.unknown.add(userId);
    sweep.promise = this.runSweep(userId, sweep).finally(() => {
      sweep.control.close();
      if (this.sweeps.get(userId) === sweep) this.sweeps.delete(userId);
    });
    return sweep;
  }

  private assertSweep(userId: string, sweep: Sweep): void {
    sweep.control.check();
    if (this.sweeps.get(userId) !== sweep) throw new CalendarTimeout();
  }

  private async readGrant(userId: string, control?: CalendarDeadline): Promise<GoogleTokenRecord | null> {
    const read = () => this.tokens.get(userId);
    const record = control ? await control.wait(read) : await read();
    if (record === null) return null;
    if (!record || typeof record.refreshToken !== "string" || !record.refreshToken) {
      throw new Error("Invalid calendar grant");
    }
    return { ...record }; // stable primitive snapshot, not mutable store object
  }

  private async assertGrant(userId: string, sweep: Sweep): Promise<void> {
    this.assertSweep(userId, sweep);
    const record = await this.readGrant(userId, sweep.control);
    this.assertSweep(userId, sweep);
    if (!record || grantIdentity(record) !== sweep.grant) {
      if (record) this.noteGrant(userId, record);
      else this.forget(userId);
      throw new ChangedGrantError();
    }
  }

  private async runSweep(userId: string, sweep: Sweep): Promise<void> {
    try {
      const record = await this.readGrant(userId, sweep.control);
      this.assertSweep(userId, sweep);
      if (!record) { this.forget(userId); return; }
      sweep.grant = this.noteGrant(userId, record);
      const windowStart = this.now(), windowEnd = windowStart + this.windowMs;
      if (!Number.isSafeInteger(windowStart) || !Number.isSafeInteger(windowEnd) || windowEnd <= windowStart) throw Error();
      const events = await this.fetchEvents(userId, record, sweep, windowStart, windowEnd);
      const meetings = this.mapEvents(userId, events, windowStart, windowEnd);
      // Last observed grant, then synchronous commit. A store that does not
      // expose an atomic revision/CAS cannot certify cross-process or ABA
      // replacement; #120 owns that contract.
      const latest = await this.readGrant(userId, sweep.control);
      this.assertSweep(userId, sweep);
      if (!latest || grantIdentity(latest) !== sweep.grant) {
        if (latest) this.noteGrant(userId, latest);
        else this.forget(userId);
        return;
      }
      this.cache.set(userId, {
        meetings, grant: sweep.grant, windowStart, windowEnd,
        freshUntilWall: windowStart + this.freshnessMs(),
        freshUntilMono: sweep.control.start + this.freshnessMs(),
      });
      this.unknown.delete(userId);
    } catch (err) {
      if (this.sweeps.get(userId) !== sweep) return;
      if (err instanceof ChangedGrantError) return; // newer grant or disconnect already observed
      if (err instanceof InvalidGrantError && sweep.grant) {
        // Preserve existing disconnect behavior for the observed grant only.
        // Never intentionally delete a visibly replaced grant. The remaining
        // read/delete atomicity gap is the separate #120 durable lifecycle.
        try {
          const latest = await this.readGrant(userId, sweep.control);
          this.assertSweep(userId, sweep);
          if (!latest) { this.forget(userId); return; }
          if (grantIdentity(latest) !== sweep.grant) { this.noteGrant(userId, latest); return; }
          this.accessTokens.delete(userId);
          this.cache.delete(userId);
          this.unknown.add(userId);
          await sweep.control.wait(() => this.tokens.delete(userId));
          this.assertSweep(userId, sweep);
          this.forget(userId);
          this.report("[google-calendar] invalid_grant, connection removed");
          return;
        } catch { /* unknown, do not assert a disconnect */ }
      }
      if (this.sweeps.get(userId) !== sweep) return;
      // Retain any complete snapshot internally, but make it non-actionable
      // and distinguish unknown from a successfully completed empty calendar.
      this.unknown.add(userId);
      this.report("[google-calendar] refresh unavailable");
    }
  }

  // --- Events fetch: fixed window, bounded pages and one forced 401 retry ---

  private async fetchEvents(userId: string, record: GoogleTokenRecord, sweep: Sweep,
    windowStart: number, windowEnd: number): Promise<GEvent[]> {
    let access = await this.accessTokenFor(userId, false, sweep, record);
    let refreshed = false, pageToken: string | undefined;
    let pages = 0, requests = 0;
    const seenTokens = new Set<string>();
    const events: GEvent[] = [];
    for (;;) {
      if (pages >= MAX_EVENT_PAGES || requests >= MAX_EVENT_PAGES + 1) throw Error("Calendar page limit");
      await this.assertGrant(userId, sweep);
      const params = new URLSearchParams({
        singleEvents: "true", orderBy: "startTime", timeMin: new Date(windowStart).toISOString(),
        timeMax: new Date(windowEnd).toISOString(), maxResults: String(EVENTS_PER_PAGE),
      });
      if (pageToken !== undefined) params.set("pageToken", pageToken);
      const url = `${this.apiBase}/calendar/v3/calendars/primary/events?${params}`;
      requests++;
      const res = await this.requestJson(url, { method: "GET", headers: { Authorization: `Bearer ${access.token}` } }, sweep.control);
      this.assertSweep(userId, sweep);
      if (res.status === 401 && !refreshed) {
        refreshed = true;
        await this.assertGrant(userId, sweep);
        access = await this.accessTokenFor(userId, true, sweep, record);
        continue; // same exact page/window, no restart or further token refresh
      }
      if (!res.ok) throw Error("Calendar page unavailable");
      if (!res.body || typeof res.body !== "object" || Array.isArray(res.body)) throw Error("Malformed calendar page");
      const body = res.body as GEventsListResponse;
      if (body.kind !== undefined && body.kind !== "calendar#events") throw Error("Malformed calendar page");
      const items = body.items === undefined && body.kind === "calendar#events" ? [] : body.items;
      if (!Array.isArray(items) || items.length > EVENTS_PER_PAGE) throw Error("Malformed calendar items");
      for (const item of items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) throw Error("Malformed calendar event");
        events.push(item as GEvent);
      }
      pages++;
      if (body.nextPageToken === undefined) return events;
      const next = body.nextPageToken;
      if (typeof next !== "string" || next.length > MAX_PAGE_TOKEN || !/^[!-~]+$/.test(next) ||
          seenTokens.has(next)) throw Error("Invalid calendar page token");
      seenTokens.add(next);
      pageToken = next;
    }
  }

  // --- Access-token minting, bound to the observed grant -------------------

  private async accessTokenFor(userId: string, force = false, sweep?: Sweep,
    captured?: GoogleTokenRecord, control = sweep?.control): Promise<AccessToken> {
    const record = captured ?? await this.readGrant(userId, control);
    if (!record) {
      this.forget(userId);
      throw new InvalidGrantError("no refresh token for user");
    }
    const grant = grantIdentity(record);
    if (sweep) {
      this.assertSweep(userId, sweep);
      if (grant !== sweep.grant) throw new ChangedGrantError();
    } else this.noteGrant(userId, record);
    const cached = this.accessTokens.get(userId);
    if (!force && cached && cached.grant === grant && cached.expiresAtMs - TOKEN_SKEW_MS > this.now()) return cached;
    const minted = await this.mintAccessToken(record, control);
    const latest = await this.readGrant(userId, control);
    if (sweep) this.assertSweep(userId, sweep);
    if (!latest || grantIdentity(latest) !== grant) {
      if (latest) this.noteGrant(userId, latest);
      else this.forget(userId);
      throw new ChangedGrantError();
    }
    const token = { ...minted, grant };
    this.accessTokens.set(userId, token);
    return token;
  }

  private async mintAccessToken(record: GoogleTokenRecord, control?: CalendarDeadline): Promise<Omit<AccessToken, "grant">> {
    const res = await this.requestJson(`${this.tokenBase}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.config.clientId, client_secret: this.config.clientSecret,
        refresh_token: record.refreshToken, grant_type: "refresh_token",
      }).toString(),
    }, control, true);
    const body = res.body && typeof res.body === "object" ? res.body as { error?: unknown; access_token?: unknown; expires_in?: unknown } : {};
    if (!res.ok) {
      if (body.error === "invalid_grant") throw new InvalidGrantError("refresh token rejected");
      throw new Error("Calendar token refresh unavailable");
    }
    if (typeof body.access_token !== "string" || !body.access_token) throw Error("Invalid calendar access token");
    const ttl = body.expires_in === undefined ? 3600 : body.expires_in;
    if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0 || ttl > 86_400) throw Error("Invalid calendar token expiry");
    const expiresAtMs = this.now() + ttl * 1000;
    if (!Number.isFinite(expiresAtMs)) throw Error("Invalid calendar token expiry");
    return { token: body.access_token, expiresAtMs };
  }

  /** Request timeout covers headers AND the JSON body, nested in the same
   * total sweep budget. No unparsable/late body is a complete empty page. */
  private async requestJson(url: string,
    init: { method?: string; headers?: Record<string, string>; body?: string },
    parent?: CalendarDeadline, parseFailure = false): Promise<{ ok: boolean; status: number; body?: unknown }> {
    const request = new CalendarDeadline(REQUEST_TIMEOUT_MS, parent);
    const cancel = () => request.cancel();
    parent?.signal.addEventListener("abort", cancel, { once: true });
    try {
      parent?.check();
      const res = await request.wait(() => this.fetchImpl(url, { ...init, signal: request.signal } as never));
      const readBody = res.ok || parseFailure;
      const body = readBody ? await request.wait(() => res.json()) : undefined;
      parent?.check();
      // Fetch resolves at headers. Abort only the discarded events response
      // before releasing its deadline or starting a 401 retry.
      if (!readBody) request.cancel();
      return { ok: res.ok, status: res.status, body };
    } finally {
      request.close();
      parent?.signal.removeEventListener("abort", cancel);
    }
  }

  // --- Filtering + mapping (the API does NOT filter — we do, in code) -------

  // Locations and shared properties are editable by invitees. Neither a
  // matching room name nor a shared mailbox establishes an office invitation.
  private mapEvents(userId: string, events: GEvent[], windowStart: number, windowEnd: number): MeetingInfo[] {
    const out: MeetingInfo[] = [], seen = new Map<string, MeetingInfo | null>();
    for (const ev of events) {
      let meeting: MeetingInfo | null = null;
      const id = typeof ev.id === "string" && ev.id.length <= 1024 && /^[!-~]+$/.test(ev.id) ? ev.id : undefined;
      if (this.isBusyMeeting(ev)) {
        const startTime = Date.parse(ev.start!.dateTime!);
        const endTime = typeof ev.end?.dateTime === "string" ? Date.parse(ev.end.dateTime) : NaN;
        if (!id || !Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime) {
          throw Error("Malformed busy calendar event");
        }
        if (endTime > windowStart && startTime < windowEnd) meeting = {
          id,
          title: this.includeTitles ? (typeof ev.summary === "string" ? ev.summary : "Meeting") : "Busy",
          startTime, endTime,
          participantIds: [userId],
          audience: { kind: "personal-calendar" },
          roomName: "",
          ...(extractMeetLink(ev) ? { meetLink: extractMeetLink(ev)! } : {}),
        };
      }
      if (!id) continue; // known ignored rows need no actionable identity
      const proof = meeting ? occurrenceOf(ev) : undefined;
      if (meeting && proof) this.occurrences.set(meeting, proof);
      if (seen.has(id)) {
        // Repeated exact expanded event IDs are duplicates, not recurring
        // occurrences with other IDs. Conflicting duplicate state is not a
        // coherent complete sweep and must not pick stale details.
        const previous = seen.get(id);
        if (JSON.stringify(previous) !== JSON.stringify(meeting) ||
            JSON.stringify(previous && this.occurrences.get(previous)) !== JSON.stringify(meeting && proof)) {
          throw Error("Conflicting calendar event");
        }
        continue;
      }
      seen.set(id, meeting);
      if (meeting) out.push(meeting);
    }
    return out;
  }

  /** Apply in-code filters. A malformed possible busy event is unknown, not
   * silently skipped merely because its time/attendee fields are unreadable. */
  private isBusyMeeting(ev: GEvent): boolean {
    if (ev.status === "cancelled" || ev.transparency === "transparent") return false;
    if (ev.start?.dateTime === undefined && typeof ev.start?.date === "string") return false;
    if (ev.attendees !== undefined && !Array.isArray(ev.attendees)) throw Error("Malformed calendar attendees");
    const self = ev.attendees?.find(a => a.self);
    if (self?.responseStatus === "declined") return false;
    if (typeof ev.start?.dateTime !== "string") throw Error("Malformed calendar event time");
    return true;
  }

}

/** Sentinel: the refresh token is permanently dead — disconnect the user. */
class InvalidGrantError extends Error {}
class ChangedGrantError extends Error {}

/** Prefer hangoutLink; fall back to a video conferenceData entry point. */
function extractMeetLink(ev: GEvent): string | undefined {
  if (ev.hangoutLink) return ev.hangoutLink;
  const video = ev.conferenceData?.entryPoints?.find(
    (e) => e.entryPointType === "video" && typeof e.uri === "string" && e.uri.length > 0,
  );
  return video?.uri;
}

export { CAL_SCOPES };

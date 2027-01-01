// ---------------------------------------------------------------------------
// Manual dependency-injection container.
//
// Constructs every framework-independent service ONCE and shares the same
// instances with the Colyseus room and the Express admin routes. Services are
// constructor-injected with their dependencies (interfaces, never concretes
// from the room) — none of them import Colyseus.
//
// The live room directory registers small adapters for all room instances in
// this process. Framework details stay inside OfficeRoom.
//
// Everything env-driven is OPT-IN. With NO env vars set the container resolves
// to the exact zero-config MVP behavior: dev auth, in-memory user repo,
// live session presence, mock calendar, and NO HR backend (the attendance
// routes are only mounted when greytHR is configured). Real auth providers /
// JWT / Postgres / Redis / GreytHR activate only when their env config is
// present, and a configured-but-unreachable datastore degrades to in-memory
// instead of crashing (plan Principle 4: integrations are optional).
// ---------------------------------------------------------------------------

import { DevAuthProvider, type AuthProvider } from "./auth/auth-provider";
import { companyPolicy } from "./auth/company/registration";
import { OpenIdCompanyProvider } from "./auth/company/openid-provider";
import { CompanySignIn } from "./auth/company/sign-in.service";
import { buildAuthConfig, type AuthConfig } from "./auth/auth-config";
import { JwtAuthProvider } from "./auth/jwt-auth.provider";
import { Profiles } from "./profiles/profile.service";
import {
  InMemoryUserRepository,
  type UserRepository,
} from "./repositories/user.repository";
import { MockCalendarAdapter } from "./integrations/calendar/mock-calendar.adapter";
import type { CalendarAdapter } from "./integrations/calendar/calendar-adapter";
import { GoogleCalendarAdapter } from "./integrations/calendar/google-calendar.adapter";
import { CompositeCalendarAdapter } from "./integrations/calendar/composite-calendar.adapter";
import {
  InMemoryGoogleTokenStore,
  RedisGoogleTokenStore,
  type GoogleTokenStore,
} from "./auth/google-token.store";
import { EventService } from "./events/event.service";
import { WhiteboardHub } from "./whiteboard/whiteboard-hub";
import { WhiteboardService } from "./whiteboard/whiteboard.service";
import { OfficeCalls } from "./calls/office-calls";
import { PresenceService } from "./presence/presence.service";
import type { HrAdapter } from "./integrations/hr/hr-adapter";
import { GreytHrEssAttendanceAdapter } from "./integrations/hr/greythr-ess-attendance.adapter";
import { AttendanceService } from "./integrations/hr/attendance.service";
import { HttpGreytHrEssClient } from "./integrations/greythr/greythr-ess.client";
import { GreytHrAuthService } from "./auth/greythr/greythr-auth.service";
import {
  InMemoryGreytHrSessionStore,
  type GreytHrSessionStore,
} from "./auth/greythr/greythr-session.store";
import { buildGreytHrLoginConfig } from "./auth/greythr/greythr-auth.config";
import { createUserRepository, createGrantConnection } from "./persistence/factories";
import type { ClosableLike } from "./lifecycle/shutdown";
import type { Database } from "./persistence/database";
import { DatabaseReadinessMonitor, type RuntimeDatabaseReadiness } from "./deployment/database-readiness";
import type { RedisStore } from "./persistence/redis";
import { NpcService, mulberry32, npcConfigFromEnv } from "./npcs/npc.service";
import { ReachableArrivals, type ArrivalService } from "./maps/arrival.service";
import { officeFloorId } from "./maps/live-dependencies";
import { diagnostic } from "./logging/logger";
import { OfficeMeetingScheduler, type MeetingScheduler } from "./meetings/scheduler";
import { OfficeMeetingRooms, type MeetingRooms } from "./maps/meeting-rooms";
import { openLayouts } from "./maps/open-layouts";
import { OfficePopulation, type RoomPopulation } from "./npcs/room-population";
import { LiveLayoutService, type LiveLayouts } from "./maps/live-layout.service";
import {
  createFloorLocationAdapter,
  type FloorLocationAdapter,
} from "./location/floor-location.adapter";
import {
  createSsidFloorResolver,
  type SsidFloorResolver,
} from "./location/ssid-floor";
import { SessionFloorSync, type FloorSyncService } from "./location/floor-sync.service";
import { OfficePoolGames, type PoolGames } from "./games/pool/pool-matches";
import { FairPoolOpponent, poolDifficulty } from "./games/pool/pool-opponent";
import { OfficeTableGames, type TableGames } from "./games/paired-tables";
import { LiveRoomDirectory } from "./rooms/live-room-directory";

// --- Synchronous, framework-free services (shared by REST + room) ----------
const meetingRooms: MeetingRooms = new OfficeMeetingRooms(() => layouts.active.building);
const mockCalendar = new MockCalendarAdapter(() => Date.now());

// --- Google Calendar: real adapter only when OAuth creds are present --------
// Mirrors the GreytHR env-gate. When GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET are
// set, we construct a per-user refresh-token store + GoogleCalendarAdapter and
// combine personal Busy with the local scheduler's office invitations.
//
// Endpoint bases are env-overridable so a local stub can stand in for Google.
const googleCalConfigured =
  Boolean(process.env.GOOGLE_CLIENT_ID?.trim()) &&
  Boolean(process.env.GOOGLE_CLIENT_SECRET?.trim());

let activeGoogleTokenStore: GoogleTokenStore = new InMemoryGoogleTokenStore();
const calendarGrants: GoogleTokenStore = {
  save: (userId, record) => activeGoogleTokenStore.save(userId, record),
  get: (userId) => activeGoogleTokenStore.get(userId),
  delete: (userId) => activeGoogleTokenStore.delete(userId),
  connectedUserIds: () => activeGoogleTokenStore.connectedUserIds(),
};

const googleCalendar: GoogleCalendarAdapter | null = googleCalConfigured
  ? new GoogleCalendarAdapter(
      {
        clientId: process.env.GOOGLE_CLIENT_ID!.trim(),
        clientSecret: process.env.GOOGLE_CLIENT_SECRET!.trim(),
        tokenBase: process.env.GOOGLE_TOKEN_BASE,
        apiBase: process.env.GOOGLE_API_BASE,
        pollIntervalMs: Number(process.env.GOOGLE_CAL_POLL_MS) || undefined,
        // GOOGLE_CAL_TITLES=false => read busy/free only, display "Busy".
        includeTitles: process.env.GOOGLE_CAL_TITLES !== "false",
      },
      calendarGrants,
    )
  : null;

// Invalidate in-flight work on a user-initiated connection change. The
// adapter handles its own invalid_grant cleanup within the active sweep.
const googleTokenStore: GoogleTokenStore = {
  ...calendarGrants,
  save: (userId, record) => {
    googleCalendar?.invalidateGrant(userId);
    return calendarGrants.save(userId, record);
  },
  delete: (userId) => {
    googleCalendar?.invalidateGrant(userId);
    return calendarGrants.delete(userId);
  },
};

const calendar: CalendarAdapter = googleCalendar
  ? new CompositeCalendarAdapter(googleCalendar, mockCalendar, meetingRooms)
  : mockCalendar;
const tableGames: TableGames = new OfficeTableGames();
const events: EventService = new EventService((name, kind) => {
  const building = container.layouts.active.building;
  return arrivals.hasVenue(building, name, kind, officeFloorId(building));
});
const presence = new PresenceService(calendar, events);
// Per-department collaborative whiteboards (in-memory; cleared on restart).
const whiteboard = new WhiteboardService();
const boards = new WhiteboardHub(whiteboard);

// Call sessions (voice/video). The cap depends on transport: LiveKit routes N
// streams server-side, a P2P mesh does not scale past ~4.
const livekitEnabled = Boolean(
  process.env.LIVEKIT_URL && process.env.LIVEKIT_API_KEY && process.env.LIVEKIT_API_SECRET,
);
const calls = new OfficeCalls({ maxParticipants: livekitEnabled ? 12 : 4 });
const poolOpponent = new FairPoolOpponent(run => {
  const task = setImmediate(run);
  return { clear: () => clearImmediate(task) };
}, poolDifficulty(process.env.POOL_AI_DIFFICULTY));
const poolGames: PoolGames = new OfficePoolGames(poolOpponent);

// Boot resolves the optional database before a room or route reads geometry.
const arrivals: ArrivalService = new ReachableArrivals();
let layouts: LiveLayouts;

// A browser check uses the peer transiently. A helper can address only a
// specific consent in a live room. Neither adapter assumes a default office.
const floorLocation: FloorLocationAdapter = createFloorLocationAdapter();
const ssidFloor: SsidFloorResolver = createSsidFloorResolver();
const floorSync: FloorSyncService = new SessionFloorSync(floorLocation.enabled(), ssidFloor, () => Date.now());

// --- Ambient NPCs (so the office never feels empty) ------------------------
// Framework-free behavior engine. Owns a seeded PRNG (NPC_SEED, default 42) so
// behavior is deterministic/testable; never reads the global clock or random.
// NPC_COUNT (default 8, 0 disables, clamped to 16). The room calls spawnAll()
// at create and tick() on its clock interval; effects become wire broadcasts.
const npcConfig = npcConfigFromEnv(process.env);
// The main floor can be a custom plan and each room owns its simulation.
const population: RoomPopulation = new OfficePopulation((floor, primary) =>
  new NpcService(floor, mulberry32(npcConfig.seed + (primary ? 0 : floor.index)), npcConfig.count),
);

// Build one admission policy for the room, REST and all sign-in paths.
const company = companyPolicy(process.env);
const authConfig: AuthConfig = buildAuthConfig(process.env, company);
const devAuth = new DevAuthProvider();
const auth: AuthProvider = new JwtAuthProvider({
  jwt: authConfig.jwt,
  fallback: devAuth,
  authRequired: authConfig.authRequired,
  defaultDepartment: authConfig.defaultDepartment,
});

// --- greytHR ESS login (only when GREYTHR_LOGIN_ENABLED=true) ---------------
const greytHrLoginConfig = buildGreytHrLoginConfig(process.env);
// Read the repository through the live getter (it's set in initContainer).
const usersProxy: UserRepository = {
  get supportsIndependentIdentities() { return container.users.supportsIndependentIdentities; },
  beginSignIn: () => container.users.beginSignIn(),
  saveIdentity: (u, address) => container.users.saveIdentity(u, address),
  getOrInitialize: defaults => container.users.getOrInitialize(defaults),
  save: (u, changes) => container.users.save(u, changes),
  invitationAddresses: (ids) => container.users.invitationAddresses(ids),
  findById: (id) => container.users.findById(id),
  all: () => container.users.all(),
};
const companySignIn = company.requested ? new CompanySignIn({
  registration: company.registration,
  provider: company.registration ? new OpenIdCompanyProvider(company.registration, authConfig.allowedEmailDomains) : undefined,
  auth: authConfig, users: usersProxy,
}) : undefined;

// Shared greytHR session store: login writes, attendance reads.
const greytHrSessionStore: GreytHrSessionStore =
  new InMemoryGreytHrSessionStore();
// One process-level expiry sweep, independent of connected room activity.
const greytHrSweep = greytHrLoginConfig?.subdomain
  ? setInterval(() => greytHrSessionStore.prune(), 60_000).unref()
  : undefined;

const greytHrAuthService: GreytHrAuthService | null = greytHrLoginConfig
  ? new GreytHrAuthService({
      client: new HttpGreytHrEssClient({
        baseUrl: greytHrLoginConfig.baseUrl,
        timeoutMs: greytHrLoginConfig.timeoutMs,
      }),
      jwt: authConfig.jwt,
      users: usersProxy,
      roles: authConfig.roles,
      defaultDepartment: authConfig.defaultDepartment,
      allowedEmailDomains: authConfig.allowedEmailDomains,
      sessions: greytHrSessionStore,
    })
  : null;

// HR / GreytHR: all attendance goes through the self-hosted ESS API. No fallback
// — greytHR is the single source of truth.
const greytHrEssAttendanceConfigured = !!greytHrLoginConfig?.subdomain;
const hr: HrAdapter = new GreytHrEssAttendanceAdapter({
  baseUrl:
    greytHrLoginConfig?.baseUrl ??
    (process.env.GREYTHR_CLIENT_URL?.trim().replace(/\/+$/, "") ||
      "http://localhost:3000"),
  sessions: greytHrSessionStore,
  timeoutMs: greytHrLoginConfig?.timeoutMs,
});
const attendance = new AttendanceService(hr);

const hrConfigured = greytHrEssAttendanceConfigured;

// The exact same immutable predicates drive route mounting and WELCOME.
// A true value offers a route; it does not assert any member is authorized,
// linked, connected to a provider or able to record attendance.
const integrationCapabilities = Object.freeze({
  hrSignIn: !!(greytHrAuthService && greytHrLoginConfig),
  attendance: hrConfigured,
  googleCalendar: googleCalConfigured,
});

// "Open greytHR" deep link in the attendance widget (user-clicked, not a server call).
const hrPortalUrl: string | undefined = greytHrLoginConfig?.subdomain
  ? process.env.GREYTHR_PORTAL_URL || `https://${greytHrLoginConfig.subdomain}.greythr.com`
  : undefined;

// --- Persistence: defaults are in-memory; initContainer() may upgrade them --
let users: UserRepository = new InMemoryUserRepository();
let database: Database | null = null;
let databaseMonitor: RuntimeDatabaseReadiness | null = null;
let redis: RedisStore | null = null;

/** One office in this process. No shadow player state or interprocess routing. */
const registry = new LiveRoomDirectory();
const scheduler: MeetingScheduler = new OfficeMeetingScheduler({
  rooms: meetingRooms,
  users: usersProxy,
  online: () => registry.roster(layouts.active.revision)?.map(row => row.player) ?? null,
  office: mockCalendar,
  now: Date.now,
  calendar: () => container.googleCalendar,
  resourceEmails: () => process.env.GOOGLE_MEETING_ROOM_EMAILS,
  reportFallback: () => diagnostic("calendar.create_fallback"),
});

export const container = {
  profiles: new Profiles(usersProxy),
  scheduler,
  meetingRooms,
  mockCalendar,
  /** Interface view of the calendar (what services depend on). */
  calendar,
  /** Per-user Google Calendar refresh-token store (connect flow + adapter). */
  googleTokenStore,
  /** Live Google Calendar adapter (background poll loop), or null when unconfigured. */
  googleCalendar,
  /** True when the real Google Calendar integration is active. */
  googleCalConfigured,
  integrationCapabilities,
  events,
  tableGames,
  presence,
  /** Per-department collaborative whiteboards (in-memory stroke store). */
  whiteboard,
  boards,
  /** Call sessions (voice/video conferences and meeting-room calls). */
  calls,
  poolGames,
  /** Ambient office NPCs (framework-free; the room wires effects to the wire). */
  population,
  get layouts(): LiveLayouts { return layouts; },
  arrivals,
  floorLocation,
  floorSync,
  auth,
  /** Auth config (providers map, jwt service, RBAC, AUTH_REQUIRED gate). */
  authConfig,
  companySignIn,
  /** greytHR ESS login service, or null when GREYTHR_LOGIN_ENABLED is not set. */
  greytHrAuth: greytHrAuthService,
  /** greytHR login config (null when disabled); carries the form subdomain. */
  greytHrLoginConfig,
  /**
   * HR adapter + attendance service (greytHR ESS). NOTE: there is no mock HR
   * adapter — the /api/hr routes are mounted only when `hrConfigured` is true
   * (GREYTHR_LOGIN_ENABLED). In zero-config dev HR is simply absent.
   */
  hr,
  attendance,
  /** greytHR ESS portal deep link, or undefined when not configured. */
  hrPortalUrl,
  hrConfigured,
  greytHrSessionStore,
  registry,
  // Installed once by the actual server before listening. With a configured
  // gate, direct room tests/alternate entrypoints fail closed until installed.
  admissionAllowed: (): boolean => process.env.OFFICE_ADMISSION_GATE_FILE === undefined,

  // Persistence — these getters return the live impls chosen by initContainer().
  get users(): UserRepository {
    return users;
  },
  /** Non-null only when Postgres is the active user store (health/shutdown). */
  get database(): Database | null {
    return database;
  },
  /** The listener starts the enterprise probe after binding and stops it before draining. */
  get databaseMonitor(): RuntimeDatabaseReadiness | null {
    return databaseMonitor;
  },
  /** Non-null only when Redis is the active Calendar grant store (health/shutdown). */
  get redis(): RedisStore | null {
    return redis;
  },
  /** Stop the grant consumer before closing its backing store. */
  get shutdownResources(): ClosableLike[] {
    const resources: ClosableLike[] = [];
    if (googleCalendar) resources.push({ close: () => googleCalendar.stop() });
    if (greytHrSweep) resources.push({ close: () => clearInterval(greytHrSweep) });
    if (redis) resources.push(redis);
    if (database) resources.push(database);
    return resources;
  },
};

export type Container = typeof container;

let initialized = false;

/**
 * Resolve the env-driven persistence backends. Idempotent and safe to call
 * before `httpServer.listen()`. Selection + graceful fallback live in the
 * factories; legacy/demo datastores can fall back in isolation. Enterprise
 * must not use temporary user/layout storage. Zero-config demo stays in-memory.
 */
export async function initContainer(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (initialized) return;
  initialized = true;

  const userResult = await createUserRepository(env);
  users = userResult.repository;
  database = userResult.database;
  try {
    const { repository, active } = await openLayouts(env, database);
    layouts = new LiveLayoutService(
      repository, active, arrivals, () => events.holdDestinations(Date.now()), calls,
      category => diagnostic(category === "layout-notification" ? "layout.notification_failed" : "layout.recovery_failed"),
    );
  } catch (error) {
    await database?.end().catch(() => {});
    database = null;
    throw error;
  }

  const durable = userResult.database;
  if (env.OFFICE_DEPLOYMENT_PROFILE === "enterprise" && durable) {
    databaseMonitor = new DatabaseReadinessMonitor(() => durable.health(false), {
      unavailable: () => diagnostic("postgres.readiness_unverified"),
    });
  }

  // Redis is only a grant store for the actual legacy Calendar consumer.
  // A stale storage URL must not become a startup dependency when no adapter
  // exists (including the certified enterprise profile with Calendar disabled).
  redis = googleCalendar ? await createGrantConnection(env) : null;

  if (redis) {
    activeGoogleTokenStore = new RedisGoogleTokenStore(
      redis,
      env.GOOGLE_TOKEN_ENC_KEY ?? env.JWT_SECRET,
    );
  }

  // Start the Google Calendar background poll loop after persistence is selected
  // so connected grants survive restarts when Redis is configured.
  googleCalendar?.start();
}

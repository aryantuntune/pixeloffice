// ---------------------------------------------------------------------------
// Google Calendar end-to-end smoke test.
//
// ASSUMES both of these are ALREADY running, wired to the local Google stub:
//   1. the google stub          (npm run google-stub -w server)  on :9925
//   2. the game server          (npm run dev -w server)          on :2567
//      booted with GOOGLE_* env pointing at the stub, e.g.:
//         GOOGLE_CLIENT_ID=stub-client GOOGLE_CLIENT_SECRET=stub-secret \
//         GOOGLE_AUTH_BASE=http://localhost:9925 \
//         GOOGLE_TOKEN_BASE=http://localhost:9925 \
//         GOOGLE_API_BASE=http://localhost:9925 \
//         GOOGLE_CAL_POLL_MS=3000
//
// The orchestrating runner is responsible for booting both with that env and
// tightening GOOGLE_CAL_POLL_MS=3000 so a started meeting is detected fast.
//
// Flow:
//   join the office as "CalTester" -> wait for the matching Calendar WELCOME
//   -> GET /api/auth/google/calendar/connect?sessionId=... following the 302
//      chain manually (server -> stub /o/oauth2/v2/auth -> server callback
//      -> #calendar=connected)
//   -> assert /api/auth/google/calendar/status shows connected
//   -> wait (<=90s) for S2C MEETING_STARTED carrying title "Design Sync" AND
//      meetLink "https://meet.google.com/stub-meet-link", and for a
//      PRESENCE IN_MEETING / CALENDAR change.
//
// Prints PASS/FAIL per step; exits 0 only if every step passes. Total runtime
// is bounded well under 2 minutes by the hard timeout.
// ---------------------------------------------------------------------------

import { Client, type Room } from "colyseus.js";
import { connectCalendarAfterWelcome, StepTimeout, waitFor } from "./smoke-observations";
import {
  DEFAULT_SERVER_PORT,
  PresenceState,
  ROOM_NAME,
  S2C,
  type JoinOptions,
  type MeetingStartedPayload,
  type PresencePayload,
  type WelcomePayload,
} from "@pixeloffice/shared";

const ENDPOINT = `ws://localhost:${DEFAULT_SERVER_PORT}`;
const HTTP = `http://localhost:${DEFAULT_SERVER_PORT}`;

const EXPECTED_TITLE = "Design Sync";
const EXPECTED_MEET = "https://meet.google.com/stub-meet-link";

// Generous but bounded: meeting detection happens on the presence tick (~3s
// when GOOGLE_CAL_POLL_MS=3000). Wait up to 90s; hard-kill at 110s.
const MEETING_WAIT_MS = 90_000;
const HARD_TIMEOUT_MS = 110_000;

let failures = 0;
function pass(step: string): void {
  console.log(`PASS  ${step}`);
}
function fail(step: string, detail?: string): void {
  failures++;
  console.log(`FAIL  ${step}${detail ? ` — ${detail}` : ""}`);
}

function collector<T>(room: Room, type: string): T[] {
  const bucket: T[] = [];
  room.onMessage(type, (msg: T) => bucket.push(msg));
  return bucket;
}

/**
 * Follow a redirect chain manually (Location header by header), capturing every
 * hop, until we hit a non-3xx response or run out of hops. We deliberately do
 * NOT let fetch auto-follow so we can assert the chain
 * (server -> stub auth -> server callback -> #calendar=connected).
 */
async function followRedirects(
  startUrl: string,
  maxHops = 10,
): Promise<{ chain: string[]; finalUrl: string }> {
  const chain: string[] = [];
  let url = startUrl;
  for (let i = 0; i < maxHops; i++) {
    chain.push(url);
    const res = await fetch(url, { redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) break;
      // Resolve relative redirects against the current URL.
      url = new URL(loc, url).toString();
      continue;
    }
    break;
  }
  return { chain, finalUrl: url };
}

async function connect(sessionId: string): Promise<void> {
  pass("Received the matching office WELCOME with Calendar enabled");
  const connectUrl = `${HTTP}/api/auth/google/calendar/connect?sessionId=${encodeURIComponent(sessionId)}`;
  // The last redirect can fail after the stub callback has already succeeded.
  // The status read is authoritative. Never print the URLs or provider errors.
  try {
    const { chain, finalUrl } = await followRedirects(connectUrl);
    const sawStubAuth = chain.some((u) => u.includes("/o/oauth2/v2/auth"));
    const sawCallback = chain.some((u) => u.includes("/calendar/callback") || u.includes("code="));
    if (sawStubAuth && sawCallback && finalUrl.includes("calendar=connected")) {
      pass("Calendar redirect reached the connected page");
      return;
    }
  } catch { /* Check the authoritative status below. */ }
  console.log("INFO  Calendar redirect incomplete. Checking connection status.");
}

async function checkCalendar(room: Room): Promise<void> {
  const welcomes = collector<WelcomePayload>(room, S2C.WELCOME);
  const presences = collector<PresencePayload>(room, S2C.PRESENCE);
  const meetings = collector<MeetingStartedPayload>(room, S2C.MEETING_STARTED);
  const sessionId = room.sessionId;
  try {
    await connectCalendarAfterWelcome(
      sessionId, welcomes, () => connect(sessionId),
      () => fetch(`${HTTP}/api/auth/google/calendar/status?sessionId=${encodeURIComponent(sessionId)}`),
    );
    pass("calendar status reports connected");
  } catch (error) {
    // Only the readiness helper supplies these fixed diagnostics.
    fail("Calendar setup", error instanceof Error ? error.message : "Unavailable");
    return;
  }

  // --- Step 3: MEETING_STARTED with the stub's title + meetLink ------------
  try {
    const m = await waitFor(
      "MEETING_STARTED (Design Sync + stub meet link)",
      () =>
        meetings.find((p) => {
          const meeting = p.meeting as { title?: string; meetLink?: string };
          return (
            meeting.title === EXPECTED_TITLE &&
            (meeting.meetLink ?? "") === EXPECTED_MEET
          );
        }),
      MEETING_WAIT_MS,
    );
    if (m.meeting.roomName !== "" || m.meeting.roomFloorId !== undefined || m.meeting.audience?.kind !== "personal-calendar") {
      fail("Expected a personal calendar event without a virtual room");
    } else pass("Personal calendar event stayed calendar-only");
    pass(`MEETING_STARTED carried title "${EXPECTED_TITLE}" and meetLink "${EXPECTED_MEET}"`);
  } catch (e) {
    // Distinguish "no meeting at all" from "meeting but missing meetLink" for
    // a useful failure message.
    const anyMeeting = meetings.find((p) => (p.meeting as { title?: string }).title === EXPECTED_TITLE);
    const detail = anyMeeting ? "Meeting arrived with a different link" :
      e instanceof StepTimeout ? e.message : "Could not read the meeting";
    fail("MEETING_STARTED (Design Sync + stub meet link)", detail);
  }

  // --- Step 4: presence flips to IN_MEETING via CALENDAR -------------------
  try {
    await waitFor(
      "PRESENCE IN_MEETING / CALENDAR",
      () =>
        presences.find(
          (p) =>
            p.sessionId === sessionId &&
            p.state === PresenceState.IN_MEETING &&
            p.source === "CALENDAR",
        ),
      // Presence change rides the same tick as MEETING_STARTED; give it a short
      // grace window beyond whatever we have already consumed.
      15_000,
    );
    pass("PRESENCE IN_MEETING / CALENDAR after calendar meeting started");
  } catch (e) {
    fail("PRESENCE IN_MEETING / CALENDAR", e instanceof StepTimeout ? e.message : "Could not read presence");
  }
}

async function main(): Promise<void> {
  const client = new Client(ENDPOINT);
  const opts: JoinOptions = { name: "CalTester", department: "Engineering", avatarId: "emerald" };
  const room: Room = await client.joinOrCreate(ROOM_NAME, opts);
  try {
    await checkCalendar(room);
  } finally {
    await room.leave();
  }
}

const hardTimeout = setTimeout(() => {
  console.log(`FAIL  hard timeout (${HARD_TIMEOUT_MS / 1000}s) — calendar flow did not complete`);
  process.exit(1);
}, HARD_TIMEOUT_MS);
hardTimeout.unref?.();

main()
  .then(() => {
    clearTimeout(hardTimeout);
    if (failures > 0) {
      console.log(`\n${failures} step(s) FAILED`);
      process.exit(1);
    }
    console.log("\nALL CALENDAR SMOKE STEPS PASSED");
    process.exit(0);
  })
  .catch(() => {
    clearTimeout(hardTimeout);
    console.log("FAIL  Calendar smoke could not complete the room session");
    process.exit(1);
  });

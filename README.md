# PixelOffice

[![CI](https://github.com/aryantuntune/pixeloffice/actions/workflows/ci.yml/badge.svg)](https://github.com/aryantuntune/pixeloffice/actions/workflows/ci.yml)

PixelOffice is a multiplayer virtual office inspired by Pokémon Emerald that helps
distributed teams feel present, connected, and aware of each other's availability
without becoming a surveillance tool. You open the office in your browser, spawn at
your department desk, walk a pixel-art building across multiple floors, and instantly
see who is online, who is available, who is in a meeting, and who is taking a coffee
break. The true product is **presence + meetings + social interaction + team
awareness** — the map is just the visualization layer. There is no keystroke logging,
mouse tracking, screenshot capture, or productivity scoring, ever.

## Design snapshots

Each link shows a separately reviewed change. The dates and revisions identify
the merge into `nabh/improvements` for that part of the office.

- 29 Dec 2026 · [Homepage sample of the starter office, #426 (`7ff6740c`)](https://github.com/aryantuntune/pixeloffice/pull/426)
- 31 Dec 2026 · [Compact office plan for eight desks, #511 (`8a8083bb`)](https://github.com/aryantuntune/pixeloffice/pull/511)
- 31 Dec 2026 · [My desk and its display controls, #510 (`33a4418d`)](https://github.com/aryantuntune/pixeloffice/pull/510)
- 1 Jan 2027 · [Window Weave for two players, #528 (`8c304b8f`)](https://github.com/aryantuntune/pixeloffice/pull/528)
- 1 Jan 2027 · [Map Studio floor links and arrival points, #534 (`59f83411`)](https://github.com/aryantuntune/pixeloffice/pull/534)
- 1 Jan 2027 · [Map Studio furniture selection during a search, #535 (`411a555c`)](https://github.com/aryantuntune/pixeloffice/pull/535)

<details>
<summary>Historical screenshots of the June 2026 prototype</summary>

These four images show the early office at the
[6 June 2026 revision `fb5c6b4` (UTC)](https://github.com/aryantuntune/pixeloffice/commit/fb5c6b4c12727556808037420c68b9b40e80f6c0).

![Prototype office with teammates at their desks](docs/screenshots/office.png)

<p align="center">
  <img src="docs/screenshots/coffee-break.png" width="49%" alt="Prototype coffee break in the Coffee Area" />
  <img src="docs/screenshots/meeting.png" width="49%" alt="Prototype meeting invitation with a pulsing Join button" />
</p>

<p align="center">
  <img src="docs/screenshots/login.png" width="60%" alt="Prototype login screen" />
</p>

</details>

> **Building on PixelOffice?** Engineers and AI agents should start with
> [AGENTS.md](AGENTS.md) — the constitution, architecture, module map, wire protocol,
> and contributor conventions all live there.

---

## Quickstart

```bash
npm install          # installs all workspaces (shared, server, client)
npm run dev          # server on :2567, client on :5173
```

Then open **http://localhost:5173**. Pick a name, department, and avatar, and click
**Enter Office**. (With **greytHR sign-in** enabled you instead enter your **Employee
No + password** — your name and department come from greytHR.)

To see multiplayer presence, **open http://localhost:5173 in two or more browser
windows** (or share your LAN IP with a teammate). Each window is a separate avatar;
move one with the arrow keys / WASD and watch it move in real time in the others.

> **Low file-watcher limit?** If `npm run dev` fails with `ENOSPC: System limit for
> number of file watchers reached`, either raise the limit
> (`sudo sysctl fs.inotify.max_user_watches=524288`) or run without watchers:
> `npm run start -w server` (server) and a built client preview
> (`npm run build -w client && npm run preview -w client`).

---

## Feature Tour

New to the office? Start with [Your first day in PixelOffice](docs/first-day.md).

Everything below is **built and working today** in the zero-config dev experience.

### The building & moving around

- **Multi-floor building.** Three floors connected by **elevators**: a **Ground**
  lobby/reception, **Floor 1** with four corner cabins + a desk cluster + a coffee
  nook, and **Floor 2**, the rich main office (Reception, Engineering / Product /
  Design / HR departments with desks, Meeting Rooms A/B/C, Coffee Area, Lounge). New
  players normally start at a free department desk on Floor 2. Custom layouts
  can set an entrance floor and choose a reception-first arrival policy.
- **Elevators (human agency).** Walk your own avatar onto an elevator tile to ride
  between floors — nothing teleports you automatically. Each floor is floor-scoped:
  you only see and hear players on your current floor.
- **Movement.** Use the arrow keys or WASD. On touch-first devices, tap an arrow
  for one step or hold it to keep walking. **Settings → Walking buttons** controls
  their visibility on any device. The top bar shows the current area on wider screens.
- **Keyboard controls.** Open **Settings** and expand **Keyboard controls** for
  movement, the current game or whiteboard prompt, chat and floor reactions.
  Clear **Office letter and number shortcuts** to turn off W, A, S, D, E and
  1–4 in the office. Arrow keys, walking buttons and the named actions still
  work. Games, whiteboards and Studio keep their own controls. The browser
  saves your choice locally. **This tab only** means it applies until reload.
  Close Settings before using a shortcut. In a focused chat field, Enter sends
  while connected and Escape leaves the field with the draft intact.
- **Minimap and Team.** Select a dot or focus a teammate in **Team** and
  press Enter to pan the camera. The avatar stays in place. Select **Map** to
  collapse or expand it. While a floor loads, room labels and camera controls
  wait for the matching map. If loading fails, choose **Retry loading**.
- [Layout format and validation](docs/office-layout.md) covers editable drafts, collision layers,
  accessible seating, linked floors and compatibility with older plans.
- [Draft administration](docs/layout-storage.md#draft-api) explains who can
  access a plan, how to handle a stale edit and how to restore a draft.

### Presence & status

- **Presence states & sources.** Every avatar carries one of six states —
  `AVAILABLE`, `IN_MEETING`, `FOCUS`, `BREAK`, `AWAY`, `OFFLINE` — each with a
  transparent *source* so the team knows where it came from: `CALENDAR` (an active
  meeting), `MANUAL` (you picked it), `EVENT` (you joined a coffee break), `AUTO`
  (idle timeout), or `SYSTEM` (default). Presence is resolved by a pure engine on the
  server and pushed to clients; the UI only displays it.
- **Map symbols.** A calendar beside a name means In Meeting, headphones
  mean Focus, a cup means Break and a crescent means Away. Team shows the
  status in words. Badges and the four quick reactions use built-in pixel
  art, so the map and buttons work without an emoji font.
- **Status selector.** The top-bar pill opens a dropdown: Available / Focus / Break /
  Away. Picking **Available** clears any manual override and lets automatic rules take
  over again.
- **Auto-away.** No activity for `AWAY_TIMEOUT_MS` (default 90s) flips you to `AWAY`
  (source `AUTO`). Walking or sending a message brings you back. At a game table,
  an accepted action refreshes only your own timer. A rejected shot or another
  player's turn leaves your timer alone. Your chosen status stays in effect.

### Social & communication

- **Chat & reactions.** Send a short message that pops as a speech bubble over
  your avatar. While exploring, use the buttons by Chat or press **1** for Wave,
  **2** for Thumbs up, **3** for Coffee or **4** for Heart. Each press sends once
  to your floor. **Wave to this floor** on a profile has the same audience.
  Your bubble appears on confirmation. Colleagues also see a message in Office
  updates.
- **Desktop popups for greetings and reactions** are off by default. Turn them
  on in Settings or allow just incoming calls. Browser permission is shared
  with call alerts. Turning reactions off keeps the in-office feedback and
  leaves call alerts alone. A saved Off applies across open tabs for this
  site in the same browser profile. A saved On applies to new tabs and
  reloads. In a tab that was already off, turn it on explicitly. If the
  browser blocks saving, the choice lasts only in this tab until reload.
- **My desk.** Open your status menu and choose **My desk** for a personal
  illustration. **Arrange desk** lets you mix landscape and portrait monitors,
  with up to three displays including one laptop. Change the lighting to keep
  your setup or choose a preset to replace it. **Return to office** keeps your
  choices and undo history until the office session ends. A fresh welcome starts
  with Morning. This view works without an assigned desk and leaves the map alone.
- **Profiles.** Choose ⓘ on a Team row for a live profile. It follows the person's
  current room and closes when they leave the visible roster. Double-click your own
  avatar or use the status menu to edit your display name, department and color
  without changing your position.
- **Coffee breaks & social events.** An admin starts a **Coffee Break**, **Tea Break**,
  **Team Gathering**, or **Town Hall**. Everyone gets a toast and a "Happening now"
  entry with a **Join** button; joining walks you to the venue and sets `BREAK`.
- **Department whiteboards.** Approach a whiteboard and choose **Open** or press
  **E**. Wait for the drawing to load. Everyone viewing that department's board
  on the same server can edit it. **Clear board** affects everyone. A restart
  erases these drawings.
  See [whiteboard limits and recovery](docs/whiteboards.md) before using them.
- **Ambient NPCs.** Up to 16 server-driven NPCs wander, sit at vacant desks, take
  coffee breaks, and occasionally chat — ambience, never deception (they never join
  meetings or touch HR).

### Meetings

- **Scheduling.** Open **Meetings** or, for administrators, **Admin → Meetings**.
  Choose specific colleagues on your current floor, **Just me**, or confirm
  **Everyone in the office**. The organizer is included. Each colleague is listed
  once, even with several tabs open. Remove unavailable recipients or wait for
  them to return. Admins can also choose from the online list in the registered
  room. This is a view of connected people, not an organization directory.
- **Meeting rooms.** Pick a room by floor or use approximate seat capacity to
  select one automatically. Rooms are shared. An office without meeting rooms
  supports calendar-only meetings. At the scheduled time, invitees see the
  meeting card. **Join** seats you in the office room if one is available.
  **Open Meet** opens the video link when available.
  After dismissing the banner, open **Team → Meetings → Show invitation**
  to bring the current actions back. You still choose whether to join or
  open the link. A replacement invitation or room change shows a fresh banner.
- **Meeting details.** A personal calendar card follows the event's title,
  time and video link. An office invitation keeps the title, time and room
  chosen in PixelOffice. A confirmed video link can arrive later or disappear
  after a calendar refresh. Display updates keep your seat and dismissal.
  This requires a client and server that support live card updates.
  **On your calendar** identifies a personal calendar event. An office
  meeting can show **Everyone** or the number of distinct office accounts
  selected, including the organizer when added. The row is omitted for an
  unknown audience. No count indicates attendance or confirmed delivery.
- **Delivery.** Office-wide meetings include people who join later. When Google
  Calendar is connected, external guest invitations for this choice use known
  addresses of online colleagues. The result reports the calendar outcome and
  any omitted guests. A created event does not confirm delivery. If a reply is
  lost, check the office and calendar before submitting again.
- **Local meeting lifetime.** The server keeps its in-memory copy until the
  first room tick or successful local scheduling write at or after the end time.
  Rooms normally tick every three seconds, including when empty. With no running
  room, cleanup waits for the next write or room tick. Calendar lookups never
  delete meetings. Restarting clears local copies. External events are unaffected.
- **Google Calendar integration.** Connect your calendar from the HUD. Personal
  events can set `IN_MEETING` and show **Open Meet**. To offer **Join** in the
  office, schedule in PixelOffice and choose the people and room there. A
  calendar location or shared mailbox cannot invite another office account.
  The office invitation takes priority during an overlap. The personal event
  can still set Busy, including for someone arriving during an all-hands.
  Optional title privacy shows "Busy" for imported events.

### Lounge mini-games

- **8-Ball Pool**, **Ping-Pong**, **Tic-Tac-Toe**, **Connect Four** — walk up to a
  starter station in the Lounge and choose **Play** or press **E**. Pool offers
  **vs AI** ("Pool Bot") or **group** (two people). Only players receive pool shots. A full
  table shows a notice. Games keep the status you chose. An accepted join,
  mode change, move, rematch or leave counts as activity for you alone.
  Waiting, bot turns and other players' actions never reset your Away timer.
  Games never move your avatar or check you in for attendance.
  See [table location and access rules](docs/office-interactions.md) before
  changing the layout.
- **Window Weave** is an untimed puzzle for two people. Place a 2 × 1 table
  from **Games** in the furniture library and leave a clear approach. Once
  it is part of the active office, each player can choose **Play Window Weave**
  or press **E** nearby to take a seat. Take turns sliding rows and columns or
  passing. Match all nine numbered panes to finish together. Both players choose **New puzzle**
  for another round. The starter layout stays as it is.
- **Ball in hand** — after a scratch, drag the white ball onto a clear spot.
  If the ball is still on the table after a foul, keep its position or choose
  **Reposition**. Choose **Keep position** to return to the last legal spot
  before placing a new one. Pull back from the cue ball and release to shoot.
  An invalid placement or interrupted drag leaves your turn open for another try.
- **Pocket Puzzle Book** offers six untimed, solo picture puzzles. Step into
  a Lounge away from a game prompt and choose **Puzzle book · Solo, local**.
  The numbers give the lengths of filled runs in each row and column. Leave
  at least one empty square between runs. Tap a square or use the arrow keys
  and **Space** or **Enter**. Only the filled squares count toward a solution.
  You can switch pages or close and reopen the book during the same visit.
  Leaving the area or yielding to a station, meeting or call clears the pages.
  Edits stay on this device and do not reset your Away timer.

### Identity, attendance & ops

- **greytHR sign-in & attendance (optional).** When enabled, greytHR is the office
  login: sign in with **Employee No + password**; your real **name + department** come
  from greytHR via the self-hosted ESS client proxy. A self-view attendance widget
  shows your check-in state, shift, and worked hours, with explicit **Check-in /
  Check-out** actions. PixelOffice never stores your password.
- **OAuth sign-in (optional).** Google / Microsoft OAuth replace the dev login behind
  the same `AuthProvider` interface; JWT sessions with RBAC.
- **Opt-in office floor detection.** Settings → Sync my floor shares an Office or
  Remote badge for this login. A network check or an explicitly paired Wi-Fi
  helper can move you to a detected floor. When that floor is full, Settings
  offers **Retry moving to detected floor**. Repeat readings leave a voluntary
  elevator trip alone. Turning sync off clears the badge without moving you.
- **In-browser Map Studio.** [Edit a local copy of the office](docs/office-layout.md#working-in-map-studio),
  start a blank building, arrange floors, choose an entrance and connect levels
  with stairs or elevators. Move desks and layered furniture, inspect blocked
  tiles and walk the preview. In **Drafts**, choose **Inspect draft** to view
  a saved plan floor by floor while keeping the current edits and undo history.
  Managers can save and reopen a plan, make a separate copy or restore a
  published version for editing.
  [Check the storage mode](docs/layout-storage.md) and export temporary work
  before a restart. Drafts and previews leave the live office unchanged.
- **Admin console.** The **Admin** button opens a dialog for administrators and local development to create events,
  schedule meetings, send broadcasts, and view the live roster.
- **Connection recovery.** After an unexpected drop the office tries to
  reconnect with the same identity. If a join takes 20 seconds, you can keep
  waiting for that attempt or choose **Reload page**. The office won't start a
  second join while the first is pending. Copy any unsent chat and download
  unsaved map edits before reloading. Waiting keeps local work in the tab.
  After you reconnect, press Enter to send your draft.

---

## Configuration

**Every environment variable is optional.** With none set, `npm install && npm run
dev` runs the full experience — dev login, in-memory storage, mock calendar, mock
greytHR, open admin console, ephemeral JWT, ambient NPCs. A configured-but-unreachable
integration (Postgres/Redis/greytHR/calendar) logs a warning and falls back so the
office keeps working. Copy `.env.example` to `.env` and uncomment only what you need.

### Core server & NPCs

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `2567` | Server port (REST + Colyseus ws). |
| `AWAY_TIMEOUT_MS` | `90000` | Milliseconds of inactivity before automatic `AWAY`. Only actions credited to that session reset the timer. |
| `LOG_LEVEL` | `info` | Log verbosity: `debug` / `info` / `warn` / `error` (operational events only). |
| `NPC_COUNT` | `8` | Ambient NPC cap per floor (`0` to disable, max 16). The current roster has eight characters. Only spare desks are used, keeping the entrance and the first two seats per department free for people. |
| `NPC_SEED` | `42` | PRNG seed for deterministic NPC behavior. |

### Auth, OAuth & RBAC

| Variable | Default | Purpose |
|---|---|---|
| `OFFICE_DEPLOYMENT_PROFILE` | _(unset)_ | Explicit `enterprise` security preflight or local `demo`; unset keeps legacy compatibility. [Enterprise guide](docs/enterprise-deployment.md). |
| `JWT_SECRET` | ephemeral | App JWT signing secret. Unset → random per-process secret + boot warning. Set in production. |
| `JWT_EXPIRES_IN` | `12h` | Token lifetime (jsonwebtoken format). |
| `AUTH_REQUIRED` | `false` | When `true`, a valid JWT is required to join and an admin JWT for admin writes. |
| `OFFICE_OWNER_IDS` | _(empty)_ | Exact, comma-separated Google, pinned Microsoft or company OIDC account IDs granted `superadmin`. |
| `OFFICE_ADMIN_IDS` | _(empty)_ | Exact, comma-separated account IDs granted `admin`. Owner grants take precedence. |
| `ADMIN_EMAILS` | _(empty)_ | Compatibility list of admin email addresses for verified Google sign-in and greytHR. |
| `CLIENT_APP_URL` | dynamic | Optional override for where the browser is redirected after OAuth. Unset uses `http://localhost:5173/app` for local redirect bases, or `${OAUTH_REDIRECT_BASE}/app` for non-local bases such as `https://pixeloffice.app`. |
| `DEFAULT_DEPARTMENT` | `Engineering` | Department for OAuth users who don't pick one. |
| `ALLOWED_EMAIL_DOMAINS` | _(empty)_ | Comma-separated domains allowed to sign in via OAuth. Empty = no restriction. |
| `OAUTH_REDIRECT_BASE` | _(unset)_ | Public base URL of this server; OAuth redirect URIs derive from it. Required to enable OAuth. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | _(unset)_ | Enable Google OAuth (and Google Calendar). |
| `MS_CLIENT_ID` / `MS_CLIENT_SECRET` | _(unset)_ | Enable Microsoft OAuth (both + redirect base required). |
| `MS_TENANT` | `common` | Azure AD tenant id, or `common` / `organizations` / `consumers`. |

**Sign in without greytHR.** Choose Google, Microsoft or an organization’s hosted sign-in page. The [company sign-in guide](docs/company-sign-in.md) covers OpenID Connect SSO, provider-hosted email and password or email code, assignments, HTTPS, role grants and rollback. Company sign-in forces authenticated entry and requires explicit opt-in for additional providers.

Register `${OAUTH_REDIRECT_BASE}/api/auth/google/callback` and/or
`${OAUTH_REDIRECT_BASE}/api/auth/microsoft/callback` with the providers you enable.
Set `AUTH_REQUIRED=true` for an authenticated office. Without greytHR login, the
sign-in screen offers the enabled providers. With optional
access, it also offers a separate guest form. An office using greytHR login shows
the employee sign-in form. Calendar consent is a separate action inside the office.

**If sign-in is unavailable**, check `/api/auth/config` and the server settings.
Required access needs at least one usable sign-in method. For Google or Microsoft
check the client ID, client secret, redirect base and registered callback. For
greytHR check the login setting and ESS proxy. If the server is unreachable or
returns an incomplete policy, the page offers **Try again** and keeps guest entry
hidden. Guest access requires an explicit optional policy.

A saved session is checked before entry. **Try again** rechecks it after a network
or service failure. **Use another account** clears that session locally and requests
the current sign-in options. A rejected session returns to sign-in. **Log out**
closes the office connection immediately after any unsaved Studio edits are
confirmed. A signed-in profile keeps only the avatar preference on this device.
The browser cannot confirm that a remote greytHR session ended. Remote cleanup is
best effort and the external session may still be valid. Only a linked HR
identity in an office offering HR sign-in (or a legacy server with unknown
capability) attempts that optional cleanup. No attendance action is triggered by
sign-in, retry or logout.

Each new office WELCOME reports independent **route availability** for
greytHR sign-in, attendance, and Google Calendar. Disabled integrations do not
mount controls, bind their events, issue startup requests, or schedule polling.
Availability never proves a member is connected or authorized. Enabled services
still perform live status checks using the exact current room session. An older
server omitting a capability can receive one discovery request. Only its exact
JSON route-not-found response retires that service for the session.
Unknown-session, transport and rate-limit failures remain retryable. A new
WELCOME reevaluates the flags and destroys old views and pending reads, so
the previous account cannot update the replacement widgets. Disconnecting
Calendar or recording attendance requires an explicit user action. The client
never automatically repeats an uncertain write.

### Assign office administrators

Set `AUTH_REQUIRED=true` before admitting staff. With the development default, guests can use management tools regardless of the role lists. Give every independent office a unique, strong, randomly generated `JWT_SECRET`. Store it on the server and share it only among replicas of that same office. Configure a provider and limit who may sign in there. A role grant cannot bypass a sign-in restriction. The initial members of a new office have no automatic owner privilege.

| Sign-in | How to grant access |
|---|---|
| Google | Add the exact `google:<subject>` account ID. The adapter requires a verified email. `ADMIN_EMAILS` still grants admin for a verified address, including a third-party address. Prefer the [stable Google subject](https://developers.google.com/identity/openid-connect/openid-connect#an-id-tokens-payload) when an address could change hands. |
| Company OIDC | Copy the exact `oidc:` account ID after sign-in. Its two encoded components identify the issuer and subject. Only explicit ID grants apply. |
| Microsoft | Configure the concrete tenant GUID in `MS_TENANT` and the app registration GUID in `MS_CLIENT_ID`. Use the exact `microsoft:<subject>` ID from that registration. A pinned sign-in with a subject requires a validated Microsoft v2 ID token matching the tenant, issuer, app, nonce and [UserInfo subject](https://learn.microsoft.com/en-us/entra/identity-platform/userinfo). If verification fails, sign-in fails. Generic authorities, domain aliases and legacy object-ID fallback profiles remain member-only. `ADMIN_EMAILS` no longer grants a Microsoft role. |
| greytHR | A manager or an account listed in `ADMIN_EMAILS` receives admin. Validate who your ESS proxy admits. Bare employee numbers and browser-entered subdomains cannot grant ownership. HR-only offices can administer the office without an owner grant. |

1. Have at least two designated administrators sign in with their intended accounts. In **Edit profile → Account ID**, each can copy their own eligible ID or select it manually. If the control is absent after an upgrade, sign in again. Independently confirm the person and account against the provider. Treat the ID as an identifier, never proof of identity. Keep the mappings in private server configuration.
2. Set `OFFICE_ADMIN_IDS` for management access. Reserve `OFFICE_OWNER_IDS` for selected operators. Owners receive `superadmin`, which includes every admin permission. Google and Microsoft IDs must have the exact lowercase provider prefix and a case-sensitive subject of 1–255 visible ASCII characters excluding commas, `*` and `?`. Separate entries with commas. Surrounding spaces and duplicates are ignored. An invalid entry disables that whole list with a warning. Other lists and HR manager access remain in effect.
3. Roll out with the same settings on every instance. Confirm both admins can sign in afresh and use management tools, and confirm an ordinary member cannot. Check any remaining email grants. Keep a tested route to correct server configuration in case an ID was entered incorrectly. Re-enroll after changing Microsoft apps or tenants because [Microsoft subjects are app-specific](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference).

**Upgrade and rollback.** Source-defined owner grants are retired. Before upgrading, stage the new settings and test the two administrator accounts in an isolated office with the intended registration. Keep an independent verified admin during a Microsoft migration. Allow sign-ins in progress to finish or restart them after the change. Old login state lacks the new provider binding.

Changing a grant affects the next sign-in. Existing signed roles remain valid until the token expires (12 hours by default). At the same signed deadline, HTTP requests are refused and live office connections are retired; the client asks for a fresh sign-in. Guest/demo sessions have no JWT deadline. Already admitted work may complete after expiry; provider capabilities and immediate administrator offboarding still require separate revocation controls. To end existing access immediately, drain connections and rotate the JWT signing key across all instances before reopening the office. This signs everyone out. If Calendar uses that key for stored Google tokens, plan for reconnection or a separate key migration first. To reverse a role change, restore the prior reviewed settings and restart with the same session precautions. No schema change is required.

### Voice and video calls

Start a voice or video call from a colleague's profile. **Add to call** sends
an invitation to your existing conversation, keeping the same media type.
Each invitation shows the caller and current participants. If someone joins
or leaves, check the updated audience before answering. Invitations last one
minute and disappear when their sponsor leaves. Up to four can ring at once.

While busy, **Stay in current call** declines just that invitation. **Switch
to voice** or **Switch to video** leaves your current call and moves only you.
A switch from voice keeps the camera off. Leave your current call before
using a meeting room's Start or Join controls. Check **in call** before
joining. People listed under **here** are standing in the room, while
participants may have walked elsewhere. Group merging is unavailable.

If the office cannot restore invitations when you return to a tab, choose
**Check invitations**. This refreshes the list without answering a call.

You can leave while the browser is asking for permissions.
A late grant is released and does not reopen a closed call. If you start with
the camera off, you can turn it on later. Mute and camera preferences stay
in this browser. Hang up to release the devices. Browser capture requires
HTTPS or localhost and device permissions.

| Configuration | Behavior |
|---|---|
| All three LiveKit settings unset | Direct WebRTC calls for up to four people. Clients use a public STUN server for network discovery. Restrictive networks may prevent a connection. |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` set | The managed call path uses the configured service. Use a `wss://` URL without credentials, query or fragment. Plain WebSocket is for loopback development only. Keep both key and secret on the server. |
| Partial configuration, invalid URL or unavailable service | Call setup fails visibly. Office access continues. No automatic switch to direct media. |

Drain old calls, retire incompatible servers, then deploy the client and
server together. Older clients must reload to use the new call controls. A
new client disables calls on an older server. New clients and servers
identify each participant's particular admission, even on rejoining
the same call. A legacy unlabeled signal can establish current co-membership
only. It cannot establish which earlier visit produced the signal. The
ephemeral labels are ordering checks, never media credentials.

**Managed media rollout is pending.** Keep this option off for organization
use until the membership-bound grant and provider-removal work in
[#93](https://github.com/aryantuntune/pixeloffice/issues/93) is verified.
Stopping local capture does not establish that a provider has removed
another participant. Neither office sign-in nor calendar consent is a
substitute for media authorization.

### Google Calendar (presence + Meet)

| Variable | Default | Purpose |
|---|---|---|
| `GOOGLE_MEETING_ROOM_EMAILS` | _(unset)_ | Optional room resource mapping for Google room booking, e.g. `Meeting Room A=room-a@example.com,Meeting Room B=room-b@example.com`. |
| `GOOGLE_TOKEN_ENC_KEY` | `JWT_SECRET` fallback | Optional stable secret used to encrypt Redis-stored Google refresh tokens. |
| `GOOGLE_CAL_TITLES` | `true` | When `false`, hides meeting titles (busy/free privacy mode). |
| `GOOGLE_CAL_POLL_MS` | `45000` | Scheduled calendar refresh interval. Busy ticks are skipped, not queued. |
| `GOOGLE_AUTH_BASE` / `GOOGLE_TOKEN_BASE` / `GOOGLE_API_BASE` | Google APIs | Endpoint overrides to point at a local stub for offline tests. |

Reuses the Google OAuth client. Users click **Connect Google Calendar** in the HUD to
grant `calendar.events.readonly` plus `calendar.events.owned` (incremental offline
grant). Refresh tokens are stored server-side: Redis when `REDIS_URL` is healthy,
otherwise in-memory for zero-config dev. Once a Redis grant store is selected,
a connection interruption uses its existing reconnect behavior, not a new
in-memory grant backend. Shutdown allows up to 1.5 seconds for a ready Redis
connection to acknowledge QUIT, then terminally disconnects (the driver can
take up to two further seconds to destroy a lingering socket). A missing
acknowledgment is reported without endpoint or grant details; closing the
connection does not establish that every concurrent grant write was persisted.
Background Calendar polling has at most one outstanding scheduled round. A
stalled selected-store read can delay freshness; later ticks are skipped until
the round settles. Stopping polling prevents a retired census from starting
new scheduled user refreshes, but already-started user work may finish.
Read access drives presence and Meet links;
owned-event write access lets a signed-in user create Meet-backed events from
PixelOffice. Register the extra redirect URI
`${OAUTH_REDIRECT_BASE}/api/auth/google/calendar/callback`. See
[docs/google-workspace-integration.md](docs/google-workspace-integration.md).

### greytHR ESS (login + attendance)

PixelOffice **never talks to greytHR cloud directly** — all greytHR traffic (sign-in,
attendance, profile) flows through one self-hosted **greytHR ESS client proxy** at
`GREYTHR_CLIENT_URL`. PixelOffice forwards a password once per explicit submission.
The browser uses the office JWT for the session. The server holds the proxy's
opaque session handle in memory for attendance. A local cancellation cannot undo
an operation the proxy has already accepted.

**Upgrading the client.** Office sign-in no longer saves or prefills an employee
number or password. Enter both at sign-in or use your browser's password manager.
Deploy the matching client and server together. Retire older cached builds on
all supported origins. Opening the updated app or public pages, even with a
restored session or HR disabled, and signing out each attempt to remove the two
obsolete app entries on that origin. This cleanup needs writable storage and a
visit in each browser profile. It cannot reach other origins, devices or password
managers. Administrators should handle any remaining shared workstations privately.

**After expiry or an uncertain result.** Reconnect signs in and reads your
status. If the result is unavailable, use **Check status** to ask again. A
cached fallback cannot confirm a pending action. Once status is confirmed,
review it before starting a new check-in with the current location choices or
confirming a new check-out. The office never resubmits a previous action.

| Variable | Default | Purpose |
|---|---|---|
| `GREYTHR_LOGIN_ENABLED` | `false` | When `true`, swaps the dev login card for greytHR sign-in (forces `AUTH_REQUIRED`). |
| `GREYTHR_CLIENT_URL` | `http://localhost:3000` | Base URL of the self-hosted greytHR ESS API service. |
| `GREYTHR_SUBDOMAIN` | _(empty)_ | Required, fixed tenant label for HR login and reconnect (e.g. `example`). Missing/invalid configuration keeps HR sign-in unavailable. |
| `GREYTHR_LOGIN_TIMEOUT_MS` | `120000` | Timeout for the greytHR login proxy request. |
| `GREYTHR_PORTAL_URL` | Configured tenant’s greytHR home | User-facing "Open greytHR ↗" deep link in the attendance widget. |

### Persistence (optional)

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | _(unset)_ | Postgres users and versioned office layouts; required for enterprise. Legacy/demo configured outages isolate temporary drafts and disable publication; enterprise refuses temporary startup. |
| `AUTO_MIGRATE` | `true` (when DB set) | Bootstrap fresh users and initialize office layouts. Existing user tables require explicit maintenance. |
| `DATABASE_SSL` | Enterprise: verified TLS; legacy/demo: unset | Enterprise accepts `require` or `verify-full` (both verify certificate/host), or explicit `disable` only on literal loopback. Legacy URL/driver options remain compatible; use TLS for remote storage. |
| `DATABASE_SSL_CA_FILE` | _(unset)_ | Optional enterprise trusted PEM CA bundle for the intended database. Omit for the Node trust store. |
| `REDIS_URL` | _(unset)_ | Used only when the legacy Google Calendar adapter is configured, to persist its grants. The complete startup connection/handshake/PING has a five-second budget; a failed selection is discarded and the server warns and uses memory. |

```bash
docker compose up                # starts ONLY postgres + redis
DATABASE_URL=postgres://pixeloffice:pixeloffice@localhost:5432/pixeloffice \
REDIS_URL=redis://localhost:6379 \
npm run dev                       # persist user profiles and Google Calendar grants
```

### Layout availability

Use [the registration and recovery guide](docs/layout-storage.md#process-registration-and-shutdown)
when upgrading a database-backed office. Drain older versions before enabling
publication. Each running process has one durable registration. A lost database
connection cannot release it. After an unclean shutdown, verify the old process
has stopped before removing its exact registration.

Use `GET /api/ready` to decide whether to route office traffic. A configured
database fallback in legacy/demo serves a separate temporary office with a 503 readiness
response. Enterprise requires a validated durable configuration and refuses to
bind if PostgreSQL connection, user schema, or layout startup fails. `GET /api/health` reports liveness and includes a `ready` flag.
An intentional zero-config launch remains ready. When authenticated entry is
required, readiness also requires an available locally configured sign-in method;
it does not make a live request to your identity provider. Enterprise readiness
additionally requires a fresh successful PostgreSQL connectivity observation after
startup: an unref'ed single-flight probe runs five seconds after the previous
operation settles, and a successful observation expires ten seconds after its
dispatch. While unverified (including initial startup, a failed/stalled probe or
drain), `/api/ready` returns 503 and `/api/health` remains 200 with `ready: false`.
The configured standalone admission marker gates new admission on that readiness;
it is never opened automatically. Markerless deployments must still route using
`/api/ready`. The cached check neither detects every outage immediately nor proves
ongoing database schema/write permissions, provider availability or session
revocation. Existing sessions are not disconnected by this probe.
Certified enterprise startup also refuses any nonempty legacy LiveKit URL,
API key or API secret, including incomplete settings, until private provider
admission and revocation are implemented and verified (#93). Leave all three
unset (or empty) for direct call mode. This guard leaves demo/unprofiled
configuration behavior unchanged and does not itself certify call consent or
provider privacy. The standalone release preflight enforces the same rule
before replacing a running office.

Multiple provider identities may share one mailbox. Profiles and permissions
stay separate. A fresh sign-in with a trusted address enables external
invitations. A profile edit or old session cannot set it. See the
[invitation and schema upgrade guide](docs/user-schema.md) before upgrading
an existing database. It covers delivery restrictions, maintenance,
verification and rollback.

### Presence lifetime and upgrades

Presence belongs to connected sessions in a single server process. A tab
holds its own current status and source. Closing one tab keeps the other
tabs connected. A new session resolves current inputs without restoring an
old manual status. Room disposal removes the sessions that the room owns.
The office has no persistent presence cache or transition log. Redis is
optional for Calendar grants and provides no cross-process roster.

Before rolling out this change, check for external readers of the previous
Redis keys. The office itself has none. Stop older writers across all server
instances. Mixed deployments and rollbacks can resume writes.

- Earlier releases normally set a 24-hour expiry on each
  `office:presence:<userId>` hash. A failed expiry command can leave data
  for longer.
- The old shared `office:presence-log` list held up to 1,000 changes and
  had no automatic expiry. It can outlive the last status hash.
- This release does not read, copy or delete either kind of key. Have the
  deployment owner verify the installation and apply the organization's
  retention policy to legacy data, snapshots and backups. Do not flush a
  database or remove unrelated keys. Calendar grants use separate keys.

### Operational diagnostics

Application failures use fixed categories such as `http.request_failed`,
`calendar.create_fallback` and `redis.health_failed`. Some include a numeric
HTTP status. The room emits no join, leave, movement or meeting activity logs.
Raising `LOG_LEVEL` does not enable request bodies, private values or raw
exception dumps. Each HTTP limiter uses its own in-memory key for bucketing.
Idle buckets expire without further requests.

WebSocket joins return fixed messages for failed sign-in and office errors.
A failed profile write keeps the live edit for this session and emits only
`profile.write_failed`. Colyseus warnings and errors discard their arguments.
Leave `DEBUG` unset in production, especially wildcard and `colyseus:*` debug
namespaces. The framework's independent debug traces can print payloads,
identifiers and exception details even when the application logger is quiet.

Check infrastructure separately. Disable body and authorization-header logging
in proxies, traces and crash reports. Avoid logging query strings, WebSocket
payloads and client addresses. Limit access and set an appropriate retention
period for externally managed logs. This change does not erase historical logs
or modify existing Redis data.

### Opt-in floor detection

| Variable | Default | Purpose |
|---|---|---|
| `OFFICE_SUBNETS` | _(unset)_ | Comma-separated `CIDR=floorId` pairs (e.g. `10.1.0.0/16=floor-1`); maps a subnet to a floor. IPv4 only. |
| `OFFICE_CIDRS` | _(unset)_ | Extra office ranges with no specific floor (classify Office, but don't move a floor). |
| `SSID_FLOOR_MAP` | _(unset)_ | Optional ordered Wi-Fi substring to active floor ID rules, such as `studio=ground,annex=floor-1`. |
| `FLOOR_SYNC_SECRET` | _(unset)_ | Optional deployment secret required on both helper requests, in addition to pairing. |

With no mappings the feature reports unavailable and leaves the avatar in place.
Use verified HTTPS outside direct loopback development. A trusted proxy must
overwrite forwarded headers and send the original protocol and client address.
See [floor sync setup and migration](docs/SSID-FLOOR-SYNC.md) and
[the optional Wi-Fi helper](companion/README.md).

### Serving, CORS & rate limit

| Variable | Default | Purpose |
|---|---|---|
| `SERVE_CLIENT` | `false` | Serve `client/dist` from Express on the API port (single-container deploy; the Docker image sets `true`). |
| `API_RATE_LIMIT` / `API_RATE_WINDOW_MS` | `60` / `60000` | Base per-source and verified-subject token budget on `/api`; see the [office rate budget](docs/office-rate-budget.md). Health and readiness probes are never throttled. |
| `TRUST_PROXY` | `false` | Set `true` behind a reverse proxy to trust `X-Forwarded-For` client IPs. |
| `CORS_ORIGINS` | `https://pixeloffice.app,https://www.pixeloffice.app,http://localhost:5173,http://localhost:4173` | Comma-separated allowed browser origins for `/api`. Never wildcard in production. |

> `.env` is loaded automatically at boot (no `dotenv` dependency — the server uses
> Node's built-in env-file loader and never overrides real environment variables).

---

## Tests, smoke & CI

```bash
npm run typecheck    # TypeScript checks for both workspaces and shared contracts
npm test             # typecheck, then Vitest server and client suites

npm run dev          # in one terminal (or: npm run start -w server)
npm run smoke        # in another — joins the room and exercises the wire protocol
```

The smoke test joins two clients and asserts the happy path: `WELCOME` with a walkable
spawn → move echo → second-player propagation → set-status → presence change → create
event via REST → join event → teleport + `BREAK` → schedule meeting → `MEETING_STARTED`.
Run this command only against a disposable local office without a mounted Google
Calendar integration; it checks that requirement before joining or writing.
Each creation requires HTTP 201 and the returned authoritative office ID to
match its own wire notification. Use the separate provider-stub Calendar smoke
for the integration path; ordinary smoke never treats an external ID or a
same-title notification as proof of local creation.

### Optional browser checks

After `npm ci`, run these from the repository root. The first command downloads
the two Playwright engines. Install just Chromium for the default run.

```bash
npx playwright install --only-shell chromium webkit
npm run test:browser                     # Chromium
npm run test:browser -- webkit           # WebKit
npm run test:browser -- chromium webkit  # both
```

On every push to `nabh/improvements`, **browser-checks** runs Chromium and
WebKit on the resulting commit and tree. A push containing several commits
tests its tip. Each push pays the queue, installation and execution cost of
an additional Ubuntu job. The browser job has a 15-minute execution limit.
Other branch pushes skip it.

For pre-merge evidence include `<!-- pixeloffice-browser-checks -->` in the
description of a same-repository PR into `nabh/improvements`. GitHub Actions
matches the marker anywhere in the description and ignores letter case.
Include it when opening the PR, or before a source update or reopening.
Editing the description or attaching images alone does not start a run.

Open the workflow run and check the **browser-checks** summary. Compare the
tested commit and tree with the PR candidate or resulting push. The logs
show install and execution times, engine versions and named viewport cases.
Look for both `SUMMARY PASS chromium` and `SUMMARY PASS webkit`. A cancelled,
skipped or incomplete job supplies no passing browser evidence. Keep screenshots
and independent behavior review separate from this result.

The runner builds a small in-memory Vite fixture and serves it on an ephemeral
loopback port. It uses the compact office, Floor Manager, Tic-Tac-Toe, Pong
and Pool controls with synthetic data.
Hold Enter through Add floor and New office, then release and press again.
Only the new press should propose a change. The fixture discards all proposals.
The call layout check uses inert panels. It measures the invitation scrollport
and dock in the same frame as each size or position change, with ordinary
motion and both reduced-motion settings. It never places or answers a call.
The furniture checks cover all 24 shelf cards at ordinary and increased
text spacing. **Furniture layers** opens an isolated working plan on
desktop and phone. It selects one of two identical rugs, checks a rejected
overlap, then moves, undoes and deletes a rug. The picker and **Layers here**
must agree after each edit. A local fixture supplies one synthetic plan.
No draft is saved or published.
The Tic-Tac-Toe check moves focus to the last square in short landscape and tests
all nine squares, the focus ring, Leave, scores and turn together.
The Window Weave check reads both boards and tabs through the seven move
and pass controls on a phone and in short landscape. It verifies nine hit
points per control and exactly one action after Enter.
The Pong check resizes one open game through nine viewports down to 320 × 240
and back to desktop. It checks the full court, scores, keyboard focus and Leave
with identical long names, and verifies resizing sends no game input.
The Pool check tabs to Reposition and tests both it and Keep position at nine
points, including the bottom edge, with long names and a full late-game tray.
It sends no game input.

**Floor picture** opens Map Studio with a synthetic working plan on desktop
and phone. It downloads real PNG and JSON files into a temporary browser
context, checks the image dimensions and verifies that taking a picture
preserves the editable plan, selection and history. Undo and Redo while a
PNG is encoding must discard the late result. Closing the context removes
the test downloads. The fixture never saves or publishes a draft.

The reaction popup check opens Settings in two tabs in the same disposable
browser context. It checks saved Off, a deliberate On in an existing tab
and clearing site storage. Each simulated wave still produces one bubble
and one in-office message. A fake notification interface counts attempts.
No browser permission or desktop notification is requested from the OS.
The Office symbols check exercises the same four reaction buttons at
1920×1080 and 390×844. It checks their names, keyboard and pointer
activation, artwork and forced colors. The client type check also covers
the TypeScript browser fixtures.

The one-to-one video check uses synthetic tiles without media. It checks
the **You** caption beside a long remote name through short picture strips,
hover, fallback, hiding and restoring the preview. When a line cannot fit,
the same caption can move beside the title. If the title also needs that
space, the caption stays in the picture and may be clipped. Changing text
spacing tests both transitions while the dock stays the same size.

**Playback retry** checks two independent players, one hidden for voice
and one visible for video. Chromium uses generated silence and a blank
canvas. The check requires a native autoplay refusal followed by advancing
playback after Enter or a double click. WebKit uses controlled play promises.
Both check that focus returns to the dock or stays on Mute when moved there.
The fixture never connects to a call or requests a microphone or camera.

The call layout check uses inert buttons and the real positioning code. It checks
the Leave outline, all three buttons and a separate drag on the resize
handle. It does not create a call or request a device.
The pending invitation check enlarges the type inside a fixed video dock.
It checks the full list, the count, the shorter “2 ringing” label and the
Names button when even one line would clip. It opens and scrolls the list,
then verifies that more space restores the names and removes the scroll stop.

The compact check dismisses the walking warning and holds a press on Chat
while a long invitation arrives. It checks that Chat, Map, the eye and Settings
stay in place as the invitation changes, then tabs both ways through 16
controls with a short invitation open. It expands and collapses Map, checking
the full picture for other controls, room for a complete Chat row, the focus
gap beside the launchers and the unsent selection. It never joins a meeting
or opens an external link.

The paused chat check keeps the original field in the shared HUD row while
the other controls disappear. It checks the ordinary and delayed notices,
cancelled reload, a local copy request, explicit send after recovery and
private drafts. These callbacks are inert. The check starts no network
connection and writes no file.

The status check resizes the toolbar across the word-wrap boundaries,
including larger text and a change during a press. In a narrow toolbar
the status can wrap between whole words. The network badge has its own
space below the status. Team moves to another line when the controls
no longer fit side by side. If that line leaves too little room for Map
or the Chat field, scroll to the top of the actions to find Team. Floor,
status, the eye and Settings stay fixed. Changing status never changes
the floor.

When the rows still cannot fit, scroll the invitation, Map, launchers and
Chat together. The small chevron shows where to scroll. The eye and Settings
stay at the top. Use the Map header to collapse the picture. The ordinary
layout returns as soon as there is room. A window shorter than one control
plus the top bar cannot show a complete target. Increase the window height
or close the on-screen keyboard in that case.

The short-window checks cover the two scroll endpoints, Tab in both
directions, Settings and Tools, draft selection and a press on Chat during
invitation arrival, replacement and expiry. They also verify that a passive
refit keeps the scroll position and a taller viewport restores the ordinary
layout. A separate phone check holds Join across an invitation change with
inert callbacks, then rotates the same office to landscape and back. It
checks the unsent draft, selection and focus, visits all 15 controls in
both directions and opens and closes Map. No meeting or chat action should
reach a callback. **Meeting refresh** also checks a private title and link
edit while Join has focus, a press across link replacement, stale updates,
link removal and dismissal on desktop and phone.

In a tight office, the walking notice keeps its full explanation wherever
it fits. A shorter line can use the gap between the invitation and Chat.
The existing Chat and reactions panel can scroll to make room, provided a
whole control still fits with its outline. On very short screens the centered
warning can still cover controls. Use **Dismiss warning** to see them.
Dismissing the warning leaves walking paused. The eye button hides the HUD.

The compact check also covers the three warning presentations, the Chat
scroll position and Tools after a resize. The Directory Refresh check uses the
Admin Users table and the meeting recipient picker with local test data.
It checks keyboard focus during a read, failure, retry and deliberate
Tab navigation on a laptop and phone. It sends no invitation.

Each result names the engine, viewport and control. A missing engine or resource,
page error or failed check exits nonzero. The browser job runs on integration
pushes and marked same-repository PRs as described above. A local install,
`npm test` and the app build skip browser checks. The runner needs no office
server or account and saves no screenshots. Use original captures for visual
review. Browser viewport tests do not establish physical touch behavior.

#### Reviewing an office screenshot on Windows

The optional checks above do not render the full office map.
In [one headless Chromium run](https://github.com/aryantuntune/pixeloffice/issues/403#issuecomment-8149785829),
expanding **Pair a Wi-Fi helper** in Settings left transparent pixels in the PNG
where the map should be opaque. The same view looked intact in another Chrome
version and with Canvas 2D. The cause and the effect in an interactive browser
remain unconfirmed.

If a capture shows a blank patch, keep the original PNG. In a disposable local
office with synthetic data, compare the same scene in a second browser or
renderer. Include the closed and expanded disclosure, both ends of the settings
list and the view after dismissing it. Stop before requesting a pairing code.
Record the browser channel and version, renderer, viewport, device scale and
the menu’s visible and scrollable heights.

Check the patch in the original file. A transparent pixel can look black against
a dark background. Report partial and zero alpha separately from opaque black,
and say when the PNG has no alpha channel. Attach the failure alongside the
matched control. Verify the live view independently before proposing a change
to the renderer or layout.

### Optional PostgreSQL repository tests

The default `npm test` still runs without any database. CI runs its type,
server and client commands separately to keep Vitest's normal output and
collect structured results. In **build-test-smoke** the job summary lists the
expected server skips by file. Each must match a reviewed PostgreSQL test,
including each separate suite name, the test title and the number of occurrences.
Every client case must run. Unexpected skips, unfinished tests and invalid
reports fail the job. Vitest counts files and nested suites. CI checks the
reported totals and requires at least one suite per file. The JSON report
does not expose the full suite tree to verify an exact upper bound.

The separate **postgres-contract** job provisions a disposable PostgreSQL
service and least-privileged roles, including a CREATE-denied role. It checks
the corresponding live tests with zero skips, using no existing database.
The user repository's single placeholder expands to the real contract in this
job. Some suites also run the same memory tests in both jobs, so adding the two
pass counts would double-count tests. Open the linked workflow to check each
job's own result and revision.

When adding a conditional database test, update `scripts/postgres-cases.mjs`
with the ordered `ancestorTitles` and separate `title` from the JSON report.
Keep repeated titles and retain the live checks in
`scripts/verify-postgres-ci.mjs`. Include any new suite in the workflow.
Run `node --test scripts/ci-coverage.test.mjs scripts/verify-postgres-ci.test.mjs`
to exercise the coverage checks and event selection locally.

To exercise the real PostgreSQL repository,
create a disposable database with a dedicated test role allowed to connect and
create schemas and temporary tables. Keep that role separate from the service
account and deny it write access to unrelated data.

Supply `TEST_DATABASE_URL` to the test process from a local secret store. Use
`postgresql://user:password@host:port/database` with every field explicit and
percent-encode special characters. Loopback accepts plain TCP. Other hosts use
verified TLS. The only URL option accepted is `sslmode=verify-full` or, on
loopback only, `sslmode=disable`. For the permission-denied test, optionally
supply `TEST_DATABASE_NO_CREATE_URL` for a second role on the same disposable
database that can connect but cannot create schemas. Never use a shared or
production database for these tests.

Run `npm run test -w server -- postgres-user user-repository.contract` or the
full `npm test`. The live cases start only when selected. Each one opens a single
transaction in a new private schema, verifies ownership and name resolution,
and rolls back on success or failure. The fixture never uses `DATABASE_URL` or
executes production migrations. A change to `server/db/init.sql` stops the
fixture until its exact content is reviewed. Only update the test pin after
checking that every statement is transactional and scoped to that schema.
A test of committed state across connections needs its own disposable database.
For the layout and identity suites, use the dedicated URLs documented in
[layout storage](docs/layout-storage.md#disposable-integration-tests) and
[user schema](docs/user-schema.md#disposable-integration-tests). The committed
authority contention fixture uses `TEST_AUTHORITY_DATABASE_URL` only on
`127.0.0.1` or `::1` in a separate `pixeloffice_authority_test_<suffix>`
database with CREATE and TEMPORARY permissions. It exercises real independent
transactions and leaves its verified private schemas for disposal of that
database. The basic authority fixture and the 20-case unwired authority schema
attestation suite use the rollback-only `TEST_DATABASE_URL` with a literal
loopback endpoint. Their exact reviewed schema code is not an activated
runtime authority; the mandatory CI gate requires the real PostgreSQL
attestation cases before integration. The actual
enterprise entry/admission socket tests require a separate
`TEST_ENTERPRISE_DATABASE_URL` on literal loopback in a
`pixeloffice_enterprise_test_<suffix>` database, with a non-superuser
`po_enterprise_<suffix>` role and an empty schema of the same role name as its
default current schema. The entry bootstraps its real user/layout migrations
inside that fixture. Runtime readiness uses a separate `TEST_ENTERPRISE_RUNTIME_DATABASE_URL`, a
literal-loopback `pixeloffice_runtime_test_<suffix>` database with non-superuser
`po_runtime_<suffix>` role and its own default role-owned schema. An isolated TCP
proxy cuts and stalls already-open pooled streams; the actual entry must withdraw
readiness and gated admission, recover only on a fresh probe and retain a manually
closed permit. No runtime test uses an application database or makes provider calls.
The actual startup lock-failure cases use another independent
`TEST_ENTERPRISE_STARTUP_DATABASE_URL` with a literal-loopback
`pixeloffice_startup_test_<suffix>` database, non-superuser
`po_startup_<suffix>` role and its own default role-named schema; they hold
only the fixture migration/identity/layout locks while real entry processes
must fail closed. The dedicated CI job provisions and runs these cases;
the no-database run skips them, while pure gate tests still run.
Never set any test variable to a production storage service.

### Docker

The mutable-tag image/Compose commands below are for a local demo, not a
verified organization release. For a **local demo**, explicitly set `OFFICE_DEPLOYMENT_PROFILE=demo` in the local
`.env` file. This can permit guest entry and open administration; do not expose
that office publicly. Existing unprofiled deployments retain their prior
authentication settings for compatibility.

For an organization, follow [enterprise deployment preflight](docs/enterprise-deployment.md).
Set the enterprise profile and configure its admission policy **before** allowing access.

```bash
docker build --platform linux/amd64 -t djdiptayan/pixeloffice:latest .
docker push djdiptayan/pixeloffice:latest
docker compose pull
docker compose up -d
```

The image builds the client, serves it from Express (`SERVE_CLIENT=true`), runs as the
unprivileged `node` user, exposes `2567`, and has a `HEALTHCHECK` on `/api/ready`.

### Google Cloud VM deploy (standalone Docker)

The standalone release tool uses the exact tested image digest and checks actual
application readiness before reporting success. See [standalone release and
recovery](docs/standalone-release.md) for preflight, compatibility, configuration,
rollback and predecessor retention.

Bind port 2567 to localhost only behind a trusted HTTPS proxy. Following the
guide, stage the environment file, verify the digest and database compatibility,
then run:

```bash
./scripts/deploy-pixeloffice.sh deploy "$VERIFIED_DIGEST_REF" /private/office.env --confirm-compatible /private/compatibility.receipt
```

The separate Podman Compose deployment workflow requires its own reviewed
digest and readiness migration. These commands are not for that external stack.

For an organization, start with the secure profile below, not the demo profile.
Complete the company provider registration, admission policy and fresh secret
as described in the [enterprise deployment guide](docs/enterprise-deployment.md).
The placeholders below are not a working provider registration; do not admit staff
until the checks in that guide pass.

```env
OFFICE_DEPLOYMENT_PROFILE=enterprise
AUTH_REQUIRED=true
# Supply a freshly generated value privately: openssl rand -hex 32
JWT_SECRET=
PORT=2567
CLIENT_APP_URL=https://office.example.org/app
OAUTH_REDIRECT_BASE=https://office.example.org
CORS_ORIGINS=https://office.example.org
TRUST_PROXY=true
SERVE_CLIENT=true
OIDC_ENABLED=true
# Complete your provider's issuer, client credentials and assignment policy.
```

The verified candidate runs with the Docker restart policy. Operators should use the
[recovery guide](docs/standalone-release.md) before any rollback. Useful local checks:

```bash
docker ps
curl --fail http://127.0.0.1:2567/api/ready
```

### Caddy and Cloudflare

Public traffic enters through Cloudflare and Caddy:

```text
https://pixeloffice.app -> Caddy :443 -> 127.0.0.1:2567 -> PixelOffice container
```

Edit Caddy on the VM:

```bash
cd /etc/caddy
sudo nano Caddyfile
sudo caddy fmt --overwrite /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

Current Caddyfile:

```caddyfile
pixeloffice.app {
	tls internal
	reverse_proxy 127.0.0.1:2567
}

www.pixeloffice.app {
	tls internal
	redir https://pixeloffice.app{uri} permanent
}
```

Cloudflare DNS should point `pixeloffice.app` to the VM external IP. With `tls internal`
on the origin, Cloudflare SSL/TLS mode should be **Full**. Keep VM firewall exposure to
SSH plus `80`/`443`; do not expose raw `2567` publicly.

### CI

`.github/workflows/ci.yml` runs on every push and PR: `npm ci` → `npm test` (TypeScript, server, client) →
`npm run build -w client` → boot the server → poll `/api/health` → `npm run smoke`.

---

## What's next & deeper reference

- [docs/ROADMAP-integrations.md](docs/ROADMAP-integrations.md) — forward-looking
  integration roadmap (proximity voice, M365 calendar, Slack mirror, audit log, …).
- [docs/google-workspace-integration.md](docs/google-workspace-integration.md) —
  Google Workspace setup (consent screen, scopes, admin steps, gotchas).

---

## Privacy / non-negotiables

These rules are the product, not a setting — they always hold:

- **Presence, not surveillance.** No keystroke logging, mouse tracking, screenshots,
  productivity scores, or activity ranking. The only signals are the ones you can see
  yourself: your status, your location in the office, and what you explicitly share.
  Even opt-in floor detection stores only the current Office/Remote tag + floor —
  never IPs, never a who-was-where-when history.
- **Human agency.** Meetings and events never teleport your avatar; **Join** is always
  an explicit click. Attendance check-in/out is always your action, never automatic.
- **Integrations are optional.** The office keeps working if calendar, greytHR,
  Postgres, or Redis is down — every integration degrades gracefully.

### Office roster and announcement scope

One PixelOffice server process hosts a single office. Colyseus can create
multiple live room instances when a room reaches its 120-connection limit;
this is not a tenant directory or cross-process federation. The administrator's
`GET /api/users` uses all currently welcomed sessions, counts multiple tabs
as separate connections, and keeps simulated NPCs distinguishable. If any
still-live room cannot supply a snapshot of the active layout revision, the
endpoint returns 503 instead of presenting an incomplete office as complete.
Online Google invitation candidates use the same complete snapshot and
deduplicate human account IDs; explicitly selected participants remain explicit.
An incomplete snapshot prevents an external whole-office invitation request;
the in-office meeting can still be created. The private Calendar connection
resolver retains its existing newest-room scope until its acting-account
authorization is repaired separately (#120); authenticated HR keeps its JWT
subject cross-check and resolves an unambiguous live human. Room/floor-local
movements, chats, games, and meeting interactions remain scoped as before.

An explicit `POST /api/broadcast` attempts one local announcement enqueue per
welcomed human across those rooms. HTTP 202 with `{ "ok": true, "partial": true }`
means at least one local send accepted, with known or uncertain failures among
other recipients. A 202 without failures is still **not** a delivery
acknowledgement; if none can be confirmed accepted, the API returns 503. Do
not automatically resend after partial or ambiguous acceptance. The shutdown
notice uses the same best-effort fan-out before draining the rooms. No player
history or second mutable roster is stored in the directory.

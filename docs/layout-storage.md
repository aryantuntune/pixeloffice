# Layout revisions and storage

Rooms and the active-map endpoint use the same validated snapshot. Drafts, including changes to the active plan, stay separate until explicit publication. Use the local Studio export to keep a copy before restarting a server that uses memory.

## Rooms and arrivals

Only spare desks host ambient characters. The entrance and first two desk seats per department stay available at startup. A floor without spare desks starts without ambient characters.

Members can fetch `GET /api/meetings/rooms` for the current office. Send a listed `roomName` and `roomFloorId` to `POST /api/meetings`. Older name-only selections must be unique. An automatic choice uses the smallest room with enough anchor seats, or the largest for everyone or overflow. The room list reports capacity, not a reservation. Join checks the actual floor, room type and available seats again. In an office with no rooms, meetings still affect calendar presence and can carry a video link. An empty `roomName` means there is no avatar seating.

The server advertises a current invitation in `WELCOME` or `MEETING_STARTED`. Editing a room or floor under the same meeting ID refreshes the invitation without moving anyone. Join echoes the advertised `meetingId`, `roomName` and optional `roomFloorId`. The server rechecks them against the latest calendar result. A delayed click cannot redirect someone to a different destination. An older client that sends only an ID can join a first uninterrupted offer. After a destination change, calendar outage or overlapping invitation, a returning ID requires the destination. A bounded session-only set holds at most 32 retired IDs without old destinations or timestamps. If it fills up or an ID is too large to retain, further joins on that connection require an updated client. Disconnect clears the set. A confirmed seat keeps its Leave action even if the invitation becomes calendar-only.

Leave echoes the accepted seat's `meetingId`. See [invitation identity](calendar-pagination-and-freshness.md#invitation-identity) for combined calendars and older clients that omit the ID.

With Google Calendar enabled, the invitation location names the virtual room. Its [shared event properties](https://developers.google.com/workspace/calendar/api/guides/extended-properties) include the room’s virtual floor ID so polling invitees can resolve duplicate names. No physical location or attendee position is involved. If the shared floor marker is present, it must identify the exact room in the invitation location. Removing the location, replacing it with ordinary text or supplying an invalid floor leaves the meeting calendar-only. External events without an office marker or office location can still use an automatic room. A resource address in `GOOGLE_MEETING_ROOM_EMAILS` is used only for an explicit, unique room name.

## Draft API

The public health endpoint remains at `GET /api/health`. In authenticated offices, send the session token in the Authorization header as a bearer token. Members can read the live layout. Admins and superadmins can also work with drafts and revision history. Zero-config local development needs no token. Responses are private and must not be cached.

All routes below start with `/api/maps`. Use JSON request bodies. Send exact, unmodified plan IDs using URLSearchParams for the query string. IDs can include spaces, slashes and Unicode.

| Method and path | Result |
| --- | --- |
| `GET /active` | Published `building` and `revision` together. No draft contents. |
| `GET /studio/active` | Manager-only snapshot. Read `id`, `building`, published `revision`, source `draftRevision`, `storeId` and `storageMode` together. |
| `GET /` | Plan summaries, `activeId`, `activeRevision`, `activeDraftRevision`, `storeId`, `storageMode` and `publicationEnabled`. |
| `GET /draft?id=…&storeId=…` | Editable `building`, `draftRevision` and `storeId`. |
| `PUT /draft` | Send `building`, `storeId` and `expectedDraftRevision`. A new ID requires 0 and returns 201. An update returns 200. Both return the saved document and its new draft revision. |
| `GET /history?id=…&storeId=…` | The plan ID, store ID and a `history` array of retained publication metadata, newest first. An unpublished draft returns an empty array. A missing plan returns 404. |
| `POST /restore` | Send `id`, `storeId`, publication `revision` and `expectedDraftRevision`. The response is the new draft. People in the office stay on the current publication. |

Bind the editor to the store, plan ID and exact draft revision from the document it opened. A published version may be older than the latest draft. Never copy a newer counter from the list into an open editor. Check the store, ID, revision and returned plan on each save. Save and restore replies include the store ID.

`storeId` is an opaque value for the lifetime of one office instance. It grants no permissions. The editor sends it with every write. A malformed value returns 400. A different instance returns 409 with `STORE_CHANGED` before reading or writing the repository. Even a PostgreSQL-backed process gets a fresh ID after a restart. Keep requests for an editing session on one server. If storage changes, export your work, explicitly reopen the saved plan or save a copy with a new plan ID and expected revision 0. Do not retry with a replacement store ID.

In-office Studio keeps the room and management requests on the same instance.

- In a draft-only office a manager's `WELCOME.draftStoreId` identifies the draft store. It does not identify public floor geometry. A publishing office sends `WELCOME.building.storeId` even when publication is temporarily unavailable.
- Studio includes `office=draft` or `office=publishing` and `storeId` on management requests. Preserve the query string and expose the `X-PixelOffice-Studio` response header through your proxy. The server checks the office type and store after checking access and before using the repository. The client checks the returned type and store again. A lost or mismatched write confirmation can mean the change already took effect.
- Only an older draft-only admission without either ID can learn its binding from a successful typed overview or active-document read. A reconnect starts fresh. Standalone Studio uses its own management check. Neither ID nor the office type grants access.

For draft saves and restores, older API clients may omit `storeId`. They still compare counters, which can repeat after a memory restart. Upgrade those clients before relying on restart protection.

The document limit is 4 MiB of compact UTF-8 JSON. The upload endpoint allows another 1 KiB for the request envelope. Use compact JSON. The larger parser runs only after authorization. Invalid documents return 400 with validation details, oversized bodies return 413 and missing plans or versions return 404. On a 409 draft conflict, keep a local copy, inspect `currentRevision`, and reload or save under a fresh ID. For a 503 storage failure, keep the local document and re-read the draft before trying another write. An interrupted response may have followed a successful commit.

Draft documents must round-trip through the server's supported format. A submitted unsupported field returns 400 with `INVALID_LAYOUT` and a bounded `UNSUPPORTED_FIELD` validation detail. A stored draft or historical publication requiring a newer or otherwise incompatible format returns 409 with `UPGRADE_REQUIRED`; even a matching revision or explicit restore does not authorize overwriting such a document. No new revision is created. Keep local exports and use a server compatible with the authoritative stored format. Shape-safe incomplete geometry can still be saved and repaired; publication requires a playable layout.

A legacy `POST /` with a raw building can only create a draft with an unused ID. An optional validated `storeId` is transport metadata, not part of that building. Other unsupported document fields are rejected, just as on the versioned endpoint. Existing IDs and all legacy `POST /:id/activate` requests return 409 with `UPGRADE_REQUIRED`. Older Studio builds used the same sequence for preview and activation, so the server cannot infer a publication decision. Export any open edits before upgrading. Use the explicit draft endpoint for IDs that overlap route names.

This stage exposes draft administration only. The server reports `publicationEnabled: false`. Rooms participate in the internal handoff described below. The server enforces one registered publisher for the internal handoff. [Map Studio](office-layout.md#save-and-recover-drafts) saves only on an explicit action. It supports independent JSON export even when draft storage is unavailable.

| Storage mode | Operator action |
| --- | --- |
| `memory` | No database was requested. Restarting discards every edit. |
| `postgres` | Layouts share the users database pool. Run both migrations when automatic migration is off. |
| `degraded` | A database was requested but its connection or layout access was unavailable, without establishing a readable active document. The temporary office accepts drafts only. Export edits, repair storage and restart. Reconcile changes explicitly against the recovered draft. There is no automatic upload. |

If startup reads an incompatible or unreadable active publication, or finds existing layout records with no active pointer, it stops instead of substituting a temporary office or seeding over the stored record. Check the stored layout and restore a compatible server release. This is distinct from a connection or migration failure; no process is registered on behalf of an unreadable publication.

## Explicit publication contract for integration tests

Normal startup still selects `createMapsRouter`. It reports `publicationEnabled: false` and has no publish handler. The test router `createPublishingMapsRouter` takes the live coordinator with its process admission guard. Enabling this path in the running office is a later rollout step after single-writer registration, room dependencies, confirmed whiteboards and revision-aware clients are in place. There is no runtime switch.

In that router, a manager can explicitly approve one saved draft against one live version. `POST /api/maps/publish` accepts only a compact JSON object up to 4 KiB with these five fields.

| Field | Source |
| --- | --- |
| `id` | The exact plan ID, including any punctuation. |
| `storeId` | The draft's original Studio store ID. Required on every publication. |
| `expectedDraftRevision` | The saved revision the editor opened or saved. |
| `expectedActiveRevision` | The live revision the editor reviewed. |
| `operationId` | A fresh random UUID v4 for this decision. Preserve it through retries. |

The server reads and validates the saved plan. No uploaded geometry, automatic save or legacy activation is accepted. The management guard runs before JSON parsing. Availability in the plan list can change before submission. Only the serialized transaction can determine whether another process is registered.

On HTTP 200, check the returned `storeId` and match the receipt to all four other request fields. `receipt.revision` identifies the resulting office version. `applied: false` means the original operation already committed. Even a successful receipt can describe a version that has since been replaced. Refresh the live snapshot separately.

| Response | Safe next action |
| --- | --- |
| 400 or 413 | Check the fields and size. Preserve the local draft. |
| 401 or 403 | Sign in with management access before proceeding. |
| 409 `STORE_CHANGED` | Reopen the saved draft and review the office again. Never transplant a request to a new store. |
| 409 `DRAFT_CONFLICT` or `ACTIVE_CONFLICT` | Review the new draft or live version. Keep the original edit until the user decides how to proceed. |
| 409 `OPERATION_CONFLICT` | The operation ID belongs to a different decision. Its revision is historical. Stop and verify the current office. |
| 409 `ALREADY_ACTIVE` | The validated layout matches the current office. No publication, notification or new history entry was needed. |
| 409 `LAYOUT_IN_USE` | Keep the affected floor or space usable. A reason and floor ID explain the blocked change without identifying anyone. |
| 409 `MULTIPLE_PROCESSES` | Ask the operator to check the registered servers. Do not remove a registration to bypass the guard. |
| 422 `INVALID_LAYOUT` | Resolve the draft's layout checks and save it again. |
| 503 `PUBLICATION_DISABLED` | Keep a copy and check the server's admission and storage state. |
| Busy, lost reply or uncertain commit | Keep the exact request. After the retry delay, resubmit only that request on explicit confirmation. It can still publish if the previous transaction rolled back. Do not infer success or rollback from a disconnect. |

## What a revision represents

A plan has one editable draft. Its counter starts at 1 and advances on every save or restore. A caller creating a plan supplies an expected draft revision of 0. A caller updating an existing plan supplies the revision it loaded. Unfinished drafts must fit the shared structural limits. They can still contain unresolved entrances and links.

Initialize the office before saving. The codec checks the compact JSON size in UTF-8 against the 4 MiB limit. A legacy editor cannot overwrite a draft containing explicit layout metadata. Use a version-aware editor or save under a new ID. Restoring a retained publication intentionally preserves that document's schema.

The office has a single active publication, initially revision 1. Its counter increases on every successful new publish across **all** plans. A live document always passes the shared playability checks. Changing a draft never changes the active document. Restoring a prior publication copies it to a new draft and requires the same explicit review and publication as any other edit.

The server retains the latest publication plus up to ten earlier documents **per plan**. It keeps a compact receipt for every successful publish, including those whose large documents have been retired. Receipts contain only an opaque operation ID, plan identifier and revision numbers. Reuse the same operation ID for an identical retry. Reusing an ID with different inputs is a conflict. Use randomly generated IDs and never encode a name, room occupant, address or timestamp in them. Receipts consume a small amount of additional storage per publication.

## Connected rooms

Every live room joins the layout coordinator before admitting a session. An empty room created during a commit joins the same handoff. Disposed rooms detach. The latest-room pointer for admin requests has no role in publication decisions.

- Preflight checks current and home tiles, original meeting reservations even after a calendar edit, open calls and boards, event destinations, and occupied or waiting games. A wall may not cut off the final reachable approach to an in-use station. The current shared game IDs and department board names conservatively protect matching fixtures across floors.
- During the commit, a step receives a correction to the last confirmed tile. Other actions that would change a position or add a destination prompt the caller to retry. A blocked floor report never queues movement. A new connection may retry. Chat, presence, profile edits, leaving a game, opting out and disconnects continue.
- A successful commit keeps human snapshots live and replaces only affected ambient characters. An explicit meeting return still uses the original home floor even after the entrance changes. No one joins or leaves an event or a meeting because of publication.
- The optional `building.revision` on `WELCOME` identifies the baseline. After all rooms apply the new plan, each already welcomed session receives one `BUILDING_UPDATED` with the new building summary and a `floor` snapshot containing its confirmed tile, local roster and current floor events. A pending welcome waits for all rooms to finish installation or recovery. It starts on the committed revision, or the previous revision after rollback. It cannot combine an old revision with a newer floor list. An identical publish retry sends nothing.
- Disconnect removes the player, home and meeting seats, board subscriptions, event membership and game or call seats even during publication. A broken recipient cannot interrupt cleanup or suppress notifications to other clients. The room releases a connection if its initial welcome cannot be delivered.

### Browser handoff

The client takes the confirmed tile, facing, local roster and events from the room together. The browser hides the previous geometry and pauses walking until the authenticated active read returns **the same plan ID and revision** as the room. A publishing office must also return the same store ID. A newer HTTP response must wait for its room update as well. Newer joins, departures, status changes and confirmed seat actions received while loading take effect in order. Duplicate and older room publications cannot rewind the live floor.

If the map is unavailable, select **Retry loading** to read the published plan again. Another valid publication also starts a new read. A new connection discards pending work and starts with its own welcome. Route the room connection and active reads to the same office. Identical plan IDs and counters in two independent installations do not establish that they share an office.

**Map paused** means a room update came from a different store or a newer version lacks a consistent floor snapshot. The client cancels any pending floor change and stops walking. An HTTP read alone cannot establish the current occupants or the player's position. A complete newer update from the admitted office or a fresh welcome can restore the map. If the message persists, check routing and reconnect. An older or duplicate version from the same instance does not interrupt a working floor.

New clients include the accepted `floorId` and `layoutRevision` on `MOVE`. The server rejects a delayed step after a crossing or publication even when those coordinates are walkable. A correction marked `supersededBy` cannot rewind steps taken after receiving that server baseline. A normal correction or explicit seat change still takes effect. Older clients omitting the new fields retain their original walkability and distance checks. Refresh those tabs to pick up the extra protection.

### Upgrading connected offices

Roll out the client, HTTP maps API and WebSocket room as a matched release. If they are deployed separately, drain old room connections and update both server paths before serving the new client. Have users reconnect and refresh old tabs. Keep publication disabled during the switch. On rollback, restore the matching set and reconnect.

- A versioned room and HTTP response must agree on plan ID and revision. A completely unversioned legacy pair can still load its original geometry.
- The intermediate server that returned a revision from `GET /api/maps/active` but omitted it from `WELCOME.building` is **incompatible with the new client**. It is indistinguishable from a stale room paired with a newer map. Even a matching plan ID and floor list cannot prove that walls and seats match.
- If **Map unavailable** persists after Retry, check the room and HTTP versions. Retry only rereads HTTP. It cannot supply a missing room revision. Finish the deployment and reconnect to receive a matching room snapshot.


## Write and recovery contract

1. Load the current draft revision and active office revision.
2. Submit both with a fresh operation ID. A replay returns the original receipt before checking today's counters. A stale draft or active revision otherwise rejects the request.
3. A new publish validates the exact stored draft and verifies the current active document without discarding any unsupported fields. The caller must synchronously guard all rooms, check any live room dependencies, and return every current and reserved position from the prepare callback. The repository checks each point for a surviving floor, walkability, accessibility and portal conflicts. Only an empty office may return an empty list. Hold the guard through commit and live adoption. No asynchronous guard acquisition is allowed. This repository never contacts a room or changes an avatar.
4. Commit the document, active pointer, receipt and history rotation in one transaction. Only an applied result warrants a live handoff. Discard candidate geometry after a failed preflight.
5. If the outcome is uncertain, keep layout-dependent actions gated. Reconcile against the receipt and active pointer through a **new serialized transaction on the same authoritative store**. A degraded fallback cannot publish or reconcile. Only a result from the authoritative store can release this guard, including the original memory store for a zero-config office. A plain active read can still see the previous revision while the interrupted transaction finishes. If the operation committed, adopt it once. If it rolled back, retain the last known-good office and allow an explicit retry. If storage remains unreachable, do not assume either outcome.

If the immediate reconciliation fails, the coordinator schedules one read after 1 second. The delay doubles to a maximum of 30 seconds. It stops on resolution or shutdown. The PostgreSQL adapter checks out a connection for each serialized attempt with a 4.5 second monotonic overall I/O budget, a 1.5 second lock timeout and a 3 second statement timeout. Every layout read and transaction requires a clean, idle, ready PostgreSQL checkout. It verifies the actual driver transaction state before and after SQL and the singular transaction control receipts. A dirty or busy checkout is discarded without executing SQL on it, committing another borrower's work or attempting to reset it. A failed pre-dispatch COMMIT check is a definite rejection; a lost, wrong or late receipt after dispatch remains uncertain. Recovery never resubmits a write. It can also finish an already acknowledged installation without another storage write.

## Process registration and shutdown

Use one authoritative PostgreSQL database and schema. Before enabling publication, drain **every** old server that predates registration. The guard assumes a consistent database with no asynchronous failover, a shared search path and visibility of the entire registration table. Do not run a second deployment against the same layout schema. Database registration does not synchronize presence or room state between processes.

1. Startup validates or seeds the active publication and inserts one random process UUID in the same transaction. The process can serve that layout only after the commit is acknowledged. The token has no host, person, IP address, time, session or room data.
2. More than one registered server can read the same committed layout. Editors can save drafts and replay an identical publication receipt. The server refuses a **new** publication until its own token is the only remaining one. This check runs under the same transaction lock as startup, preflight and commit.
3. A lost connection, abandoned startup, crash or missed commit reply leaves the token in place. It never expires. An office that discovers its own registration missing stops new admissions and writes. A server that falls back at startup stays isolated until restart.
4. On SIGINT or SIGTERM the coordinator stops accepting joins and writes. It cancels scheduled recovery and awaits any in-flight publication or receipt read. The server verifies the final realtime shutdown callback, closure of HTTP, disposal of every room and resolution of any pending handoff. Only then does it delete its own token before closing the database pool. An unconfirmed drain exits with an error and requires operator verification.

### Readiness

Use `GET /api/ready` for traffic routing and `GET /api/health` for process liveness. Both endpoints bypass the normal REST budget and return uncached JSON. The Docker health check uses readiness.

| Situation | Liveness | Readiness |
| --- | --- | --- |
| Intentional memory mode or a registered durable office with a settled layout | 200 | 200 |
| Database requested but startup fell back to a temporary office | 200 | 503 |
| Layout handoff pending, confirmed registration loss or drain in progress | 200 while HTTP is listening | 503 |

Readiness describes whether the office can admit clients to its committed snapshot. It does not promise database reachability for a future save. If a configured connectivity failure starts an isolated temporary office, you can use it directly and export drafts. Never route durable office traffic there. A known incompatible or unreadable active publication prevents startup instead.

### Removing a stale registration

Run the commands in the deployment environment using its existing `DATABASE_URL` and schema. The tool never creates a table, registers a new process or selects a fallback. Keep credentials out of the command line.

```sh
npm run layout:processes -w server -- list
```

**Verify the old process has stopped and all its rooms are gone.** A disconnected database session is insufficient. The list contains only opaque UUIDs. If you cannot identify a stopped process with certainty, stop all replicas, prevent automatic restarts, verify that they have all exited and list again. A server still present in service must keep its token. If shutdown or the release command lost a response, list again before deciding what remains.

For one confirmed orphan at a time, substitute its complete lowercase UUID for `TOKEN`.

```sh
npm run layout:processes -w server -- release --confirm-stopped TOKEN
npm run layout:processes -w server -- list
```

There is no bulk cleanup. If the process was stopped during a publication, on restart check the active revision and original operation receipt before choosing whether to publish again. The layout lock is transaction-scoped. The users migration in `server/src/persistence/database.ts` still uses a session advisory lock. Preserve session affinity for that migration.

Storage failures expose only a fixed category through `LayoutStorageError.reason`. Operators can distinguish connection checkout, disconnect, query, schema, timeout and release failures. The `invalid` category covers consistency or configuration errors. Keep the underlying database messages, addresses and query values out of logs.

## Database preparation

The optional PostgreSQL adapter checks out connections from the existing database pool. Schema creation uses [server/db/layouts.sql](../server/db/layouts.sql), independently of the users bootstrap. Four tables hold geometry, revision and receipt data. A fifth holds only the process UUIDs. The local transaction has bounded lock and statement waits. Failed or timed-out connections are discarded.

When automatic migration is disabled, have an operator apply the layout file once to the same database and schema as the service with standard PostgreSQL tooling. Use the operator's normal connection profile, with credentials outside command lines. For example, in the repository root, after selecting the intended database.

```sh
psql -X --set=ON_ERROR_STOP=1 --single-transaction --file=server/db/layouts.sql
```

Run migrations before serving traffic. Seed only when the new tables are empty. If existing records have no valid active pointer, inspect and reconcile from an operator backup. Never overwrite them with the starter office. Removing the layout feature does not require dropping these tables. Existing in-memory offices have no automatic migration source. Export any work that must survive before changing servers.

## Disposable integration tests

Use a separate throwaway PostgreSQL database for these committed, multi-connection tests. Its name must begin with `pixeloffice_layout_test_` and contain only lowercase letters, digits and underscores. Supply its complete URL as `TEST_LAYOUT_DATABASE_URL` to the test process. The same [test connection requirements](../README.md#optional-postgresql-repository-tests) apply. Use a dedicated role able to connect and create private schemas, with no write access to unrelated tables.

Run `npm run test -w server -- layout-repository.contract layout-store.fixture`. With the variable absent the memory and timing tests run normally. Before opening a pool, the fixture verifies the exact reviewed LF or CRLF bytes of `server/db/layouts.sql` and holds that copy for setup and reopen. Any SQL change requires reviewing the migration and explicitly updating the fixture pins. The production adapter has a separate migration path. Each test verifies the actual database and current role before DDL, creates an independent random namespace, and records its OID and the five table OIDs in the setup transaction. Every repository checkout and reopened pool verifies those identities, path resolution, owners and ordinary permanent table kinds before use. A failure discards the connection. These tests write real committed data, including process registrations in their isolated namespaces. They exercise a fresh pool on reopen, competing submissions, visibility during rollback, retention, and a lost response on both sides of commit. Discard the entire **disposable test database** after testing. The suite never guesses a name to drop or reuses the user test URL.

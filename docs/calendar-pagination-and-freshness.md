# Calendar pagination and freshness (#108)

A provider response is not an authoritative empty calendar merely because its
first page contains only transparent, canceled, all-day, or declined events.
The Google adapter freezes one events.list window at the start of each sweep,
uses the exact opaque continuation token, and commits only after every page
succeeds. It follows at most ten 50-item pages, permits at most one forced
credential refresh/401 retry of the same page, bounds the entire sweep to
15 seconds and each request (headers plus JSON body) to five seconds.
Malformed or repeated page tokens, out-of-budget traversal, malformed
potentially busy events, and conflicting duplicate IDs make the sweep unknown.
Exact duplicate expanded event IDs are deduplicated; different occurrence IDs
remain distinct even when their times coincide.

Connected calendars expose explicit fresh/unknown results for current and
upcoming meetings. A failed sweep or expired freshness window keeps the
previous complete snapshot internally but never offers its stale details or
upcoming data as current. Local/mock invitations remain usable. A connected
user with no confirmed calendar, manual status, social event or away signal
is shown to peers as the neutral "Status unavailable" (SYSTEM source), never
as Available based on a partial page. The self UI can indicate calendar
unavailability, while peer status carries no provider or token-health field.
A configured Google adapter treats unknown connection membership at startup
or after a failed/expired store census as unknown, not disconnected. Only a
successful bounded census certifies absent identities as unconnected, and
stopping the adapter retires that evidence. Known unconnected users on a
healthy census and local-only adapters retain their behavior.

## Client compatibility

The presence service retains UNKNOWN/SYSTEM internally. The wire carries
the original AWAY/SYSTEM pair plus an optional `presenceUnavailable: true`
marker in WELCOME, PLAYER_JOINED, FLOOR_CHANGED, BUILDING_UPDATED and
PRESENCE, and on the admin users endpoint. This is a legacy display fallback
only. It never sets an inactivity timer, a manual override or a user action.
Current clients decode the marker before updating the office view and show
"Status unavailable". Old clients show "Away" because their status list has no
neutral choice. Reload the matching client for accurate wording. Ordinary
manual and automatic Away, and messages from older servers without the
marker, keep their original meaning. No provider, grant, private title or
reason for an unavailable status is included with the marker.

When a refresh failure withdraws an existing invitation, the private
MEETING_ENDED payload carries optional `unconfirmed: true`. Both generations
remove Join. Current clients clear the old details, link and Join prompt.
A member who already accepted a seat keeps a generic **Leave meeting**
button during the outage. Only an explicit Leave requests a return home.
Recovery of the same meeting restores its details without a new invitation
for a seated member. A different meeting or a complete empty result releases
the old seat in place. An unconfirmed response never permits a new Join.

Clients predating the marker still show generic meeting-ended wording and
can lose the Leave control during an outage. Roll out the updated client
with the server. Normal confirmed endings have no extra field.

## Invitation identity

Use the meeting ID from `WELCOME` or `MEETING_STARTED` for Join and the ID
of the accepted seat for Leave. When calendars are combined, the office
assigns each source's meeting an opaque ID. All invitees share it, and it
stays stable over room edits and calendar interruptions while the server
is running. Even if two sources use the same event ID, room and floor, a
delayed action for one cannot join or release the other. A confirmed local
end releases its seat in place even if another calendar remains unavailable.

The scheduler creates one local meeting before attempting delivery. Its
receipt always carries the local ID, audience, title, time and destination.
Only a locally selected account can join this room. The provider's event ID
remains inside the calendar adapter. A personal event, even on a shared
mailbox, can still supply Busy and its own Meet link. The office invitation
wins the display during an overlap. An independently applicable personal event
can still set Busy for someone arriving during an all-hands.

The adapter can associate a single confirmed event with that local meeting
for the life of the in-memory record. It checks the organizer's observed
grant, event ID, opaque reference, occurrence, exact times, location, floor
and any returned calendar UID. A complete matching snapshot can supply the
video link. An edited or missing copy, a changed grant or an incomplete read
withdraws that link while preserving the local invitation. The organizer's
own matching copy can be combined in the upcoming list. Other calendars
retain their independent events. Restarting clears the association.

The office-only path keeps its existing meeting IDs. Older clients
can echo the advertised ID without knowing its format. An ID-less Leave is
accepted only when the session has joined one distinct meeting. After
joining a different meeting, clients must identify the seat they want to leave.

## Scheduling and cancellation

Scheduled polling retains one reservation through stop/restart, even if a
store command or HTTP body ignores cancellation. A deadline retires the
result and marks the affected state unknown. It does not release the actual
scheduled I/O reservation. No missed interval is replayed. If that underlying
operation never settles, the scheduler stays idle and freshness expires.
A deliberate full refresh remains independent of an outstanding scheduled
census. Only the newest census can prune cached members or start later users.
Stopping invalidates pending results and previous evidence. A response after
stop cannot authorize an invitation or publish an obsolete meeting.
For a failed event-list response the adapter cancels the unread body under
the original request deadline before a possible single 401 retry.

The adapter coalesces overlapping sweeps, cancels them on stop, binds cached
access tokens and complete snapshots to its observed refresh grant identity,
and rechecks that observed identity between pages and before committing.
Scheduling checks the grant again after address lookup and after the
provider response. A local reconnect or disconnect cancels work for the
superseded grant. An uncertain delivery leaves the local meeting in place
and never triggers a second external write.
A visibly replaced account cannot intentionally publish the earlier account's
meetings. The existing token-store interface does not expose an atomic revision
or compare-and-delete, so this is not a proof against store-level ABA,
cross-process replacement, or a replacement racing the legacy invalid_grant
delete. The durable grant lifecycle in #120 remains necessary before enterprise
Calendar capability is enabled. No live provider or external data is needed to
verify these synthetic cases.

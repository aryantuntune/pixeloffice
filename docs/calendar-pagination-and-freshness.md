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
previous complete snapshot internally but never offers its stale Join or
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
remove Join. Current clients retire the previous prompt and say the meeting
cannot be confirmed. Clients predating the marker still use the generic
meeting-ended wording. Normal confirmed endings have no extra field.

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

The adapter coalesces overlapping sweeps, cancels them on stop, binds cached
access tokens and complete snapshots to its observed refresh grant identity,
and rechecks that observed identity between pages and before committing.
A visibly replaced account cannot intentionally publish the earlier account's
meetings. The existing token-store interface does not expose an atomic revision
or compare-and-delete, so this is not a proof against store-level ABA,
cross-process replacement, or a replacement racing the legacy invalid_grant
delete. The durable grant lifecycle in #120 remains necessary before enterprise
Calendar capability is enabled. No live provider or external data is needed to
verify these synthetic cases.

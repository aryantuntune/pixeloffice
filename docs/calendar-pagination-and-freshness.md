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

The new neutral presence value is supported by the matching server and client
release. Older cached clients that predate this enum must reload the matched
client before admission; there is no negotiated mixed-version protocol yet.
New clients accept every previously supported presence value. Deployment must
coordinate client/server rollout (use the existing admission gate); do not
claim mixed-version compatibility.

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

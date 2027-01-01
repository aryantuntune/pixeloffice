# Room-scoped call admission prerequisite

This is a **direct call membership prerequisite**, not the managed-media
authorization/revocation rollout described in #93. One actual Colyseus office
room owns one call service. Two runtime copies of the same physical meeting
area can run independent calls. Private members, invitations and relay
admissions never cross these runtime boundaries. Call IDs are opaque; a
caller-supplied ID is not authority.

The process-level call registry exposes only live physical room destinations
to layout publication, not call rosters or mutable membership. Publication
must preserve every active destination, including when multiple runtime copies
occupy the same area. Disposal retires only the actual room's registration and
its call service; a failure to read a live destination is not an empty office.

## Explicit call actions

Admission uses the actual welcomed, unexpired human connection in the local
room. From the first page, every decision carries a page generation, operation
ID and expected idle state or exact current call, membership and media kind.
The client serializes actions and requires matching admission receipts before
starting media. A private decision can release the waiting controls. It cannot
start capture, rejoin or retry. Exact Leave remains available during a pending
request and when the action budget is exhausted.

Start requires an idle caller. Invite requires the existing admission and
its unchanged kind. Merge remains a recognized legacy value and is always
refused. Busy Accept keeps both conversations intact. Only an explicit
Switch can release an existing seat and take another in one synchronous
transition. The actor carries their current mute and camera choices. Moving
from voice to video leaves the camera off until the person enables it.
Room Start and Join require an idle caller in the actual room. Joining the
same admission again leaves it unchanged. The room card separates people
standing here from participants admitted to the call, who may be elsewhere.
Only eligible occupants receive the room card. Its audience contains names
and session IDs, never membership stamps. A change invalidates the previous
Join action. A single occupant can review an existing call. Starting a new
room call still requires someone else to invite.

### Offers and capacity

Each connection can hold up to four independent offers. One destination can
ring that connection once at a time. The service binds each private offer
to an opaque ID, the sponsoring admission, destination and immutable media
kind. It expires after 60 seconds on the room clock. The tick and command
paths release expired reservations. Sponsor departure and disconnect retire
only the affected offers. Declining or answering consumes just that offer.

The countdown removes expired choices. A submitted decision has up to ten
seconds to receive its exact admission, including when delivery crosses the
local countdown. A server cancellation, replacement, changed audience or
request timeout retires that consent. Neither a countdown nor a retry can
grant admission. Only the server can accept an offer before its deadline.

Admitted arrivals and departures change the call's roster revision. Every
remaining invitee gets the current audience with a new revision and the
original deadline. A stale answer cannot consume a fresh choice. Participants
may invite other people individually. Pending invitees receive the audience
without membership IDs or a list of other invitees.

The existing room Join policy gives actual entrants priority over pending
reservations. Filling the last seat cancels outstanding offers. Switch checks
the current seat, target, sponsor, recipient, live eligibility, offer,
audience and capacity before changing any membership. An unavailable target
leaves the actor's current call intact.

### Page lifetime and rollout

Page suspension retires live media and clears controls, timers and notices.
On a surviving connection the restored page asks for its own current offers.
This read has an independent three-per-second budget. A lost reply permits
a fresh read on the same page without resetting operations or deadlines.
After the initial read, the client tries again at one and three seconds.
At seven seconds it offers **Check invitations** for a manual read. Calls
and invitation answers are never retried automatically.
A fresh click is required. Page generation and per-recipient delivery order
exclude stale replies and earlier queued rings. A different connection does
not inherit offers. The service holds only live state in memory.

Drain old calls and retire incompatible servers before a matched release.
The added fields remain optional on the wire. Clients without the new stamps
receive a reload notice for unsupported actions. Updated clients check
`WELCOME.explicitCalls` before enabling calls. The call kind and audience
rules apply to both transport configurations.

## Remaining rollout gates

- #93 still needs private authenticated per-admission managed-media credentials,
  exact provider revocation/cutoff, transport retirement, failure handling,
  matched client/server migration, and independent provider-mode acceptance.
  This prerequisite neither enables managed media nor certifies the existing
  legacy token path. Do not use that path for an enterprise/private deployment.
- Synthetic loopback protocol tests establish application membership and room
  isolation, not actual media privacy or provider-side revocation. No live
  provider, microphone, camera or production account is needed for this slice.

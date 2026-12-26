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

Admission uses the actual welcomed, unexpired human connection in the local
room. Sponsors must still be current members. Ordinary Leave/Switch invalidates
offers they sponsored, just as disconnect does. Direct room joins can consume
capacity formerly available to pending invitations, so capacity is rechecked
before acceptance or switching. A full/stale target does not remove the actor
from an existing call. Its rejected offer is cancelled and can be issued afresh
by an eligible inviter. Busy Accept and an invalid Merge do not convert into
Switch; a duplicate Join does not replace the admission. A legitimate existing
legacy direct-call merge is still supported, subject to exact runtime,
eligibility and hard capacity checks. Merging actual participants retires every
remaining source offer under its original call ID. Independent survivor
invitations remain only if eligible and capacity allows; if both calls offered
the same invitee, both rings are explicitly cancelled because the displayed
ring may be either. No old offer is transferred or automatically re-issued.

## Remaining rollout gates

- #96 still needs immutable voice/video and audience consent, unique offer
  generations/expiry, explicit busy-room choices, and restore reconciliation.
  Successful legacy group merges are **not** evidence of every participant's
  consent to a new audience or media kind.
- #93 still needs private authenticated per-admission managed-media credentials,
  exact provider revocation/cutoff, transport retirement, failure handling,
  matched client/server migration, and independent provider-mode acceptance.
  This prerequisite neither enables managed media nor certifies the existing
  legacy token path. Do not use that path for an enterprise/private deployment.
- Synthetic loopback protocol tests establish application membership and room
  isolation, not actual media privacy or provider-side revocation. No live
  provider, microphone, camera or production account is needed for this slice.

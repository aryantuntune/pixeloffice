# Office subject authority (storage slice)

**Status: storage contract only.** This change does not mount an access
management endpoint, authorize a token or make offboarding effective. It must
not be treated as a production release or as approval to run a migration. It
is a prerequisite for the separate enterprise-only runtime integration of
#115. The current office still relies on signed session deadlines and, for
immediate rollout changes, a controlled drain/key rotation.

## Authority model

The existing certified company OIDC entry method verifies the organization's
admission policy. The future durable authority adds an independent deny gate.
It is not an identity provider, a new password flow, or an alternative way to
admit staff. Only a verified company identity of the configured exact issuer can
enter the authority store. Each subject has its current enabled/disabled state
and a strictly increasing, globally assigned revision. No employee names,
mailboxes, activity logs, provider tokens or access history are retained.

A first fresh, verified provider admission may create an enabled row. Later
verified admissions read the current row, including disabled rows. Never
implicitly enable a disabled subject, or create an enabled subject through the
administration interface. A disabled subject remains disabled even after
process restart. A configured owner may disable a known subject before it has
signed in, or re-enable an existing disabled subject; any re-enabled employee
still needs a fresh successful provider sign-in. Every actual state change
allocates a new revision. Retries with stale versions are conflicts, not
permission to overwrite a newer decision.

Owner changes are serialized inside a database transaction that checks the
current, enabled actor revision against the private deployment owner's
configured identity list. The acting owner cannot change their own status.
Two owners cannot concurrently disable each other; the one whose current
enabled authority commits first survives. Configuration must contain at least
one valid company owner of the exact issuer, and operators should verify two
independent assigned owners. This checks the office's configured owners,
not the IdP directory's live assignment. Removing the entire owner list or
losing those IdP accounts is an operational recovery case, never an automatic
promotion. Recovery requires a separately reviewed explicit offline procedure
with database/operator authority, validated company owner assignment and
fresh office signing key. There is no HTTP recovery bypass.

## Migration and rollback

`server/db/office-authority.sql` is an independent schema migration, not a
change to the user-profile schema. For a future approved deployment, verify
the single office database, schema, ownership/privileges and backup. Apply
this file once using a transactional migration tool in the verified schema
(e.g. `psql --single-transaction -f server/db/office-authority.sql`). An already
existing relation is an error to investigate, not permission to adopt or
replace it. Automatic application startup deliberately does not run it.
A future readiness gate must inspect the actual table/sequence, constraints,
permissions and bounded connection health, with no fallback to memory.

Keep disabled authority rows and the owned non-cycling sequence. Do not
truncate, reset, drop, or restore an earlier sequence/authority snapshot while
tokens signed with the same office key may still be valid. Backup restore,
issuer changes and a rollback to pre-authority code require an office drain,
a new isolated signing secret, independent re-verification of assigned owners
and disabled subjects, and a traffic gate until the intended policy works.
Keep the authority relation on rollback; ignoring it while admitting staff
would silently resurrect access. Do not automatically destroy access decisions
as a down migration.

## Bounded application authority service (still unwired)

The framework-independent service prepares a private revision and randomly
minted login identifier only after verified company admission, and authorizes
an exact verified token through a fresh durable read. A tracked authorization
has a strict signed office deadline and a short authority freshness lease
(default ten seconds, at most 30), measured independently of wall-clock
time. An admitted lease also keeps an immutable monotonic ceiling derived
from the signed deadline at operation entry, before any database await.
Effective UTC also cannot run slower than process-local monotonic elapsed time,
so a stalled clock cannot extend the signed lifetime on new requests. Both the number of tracked leases and
outstanding reads are bounded. Release a lease on its initiating request or
socket teardown. A shared integration timer must refresh current active
subjects through one bounded batch before the deadline; a failed/late batch
cannot renew retired leases. A successful later read enables a *new*
authorization, but does not resurrect previously retired leases. A backwards
or invalid server-clock observation disables the affected authority instance
until clock correction and process restart: neither signed deadlines nor
freshness leases may expand because a clock moved backwards.

Local owner changes advance a mutation fence before accessing storage, so
an admission or refresh dispatched against pre-change state cannot authorize
or renew after the change started. The store rechecks the authenticated actor's
signed wall and operation-entry monotonic deadlines after obtaining the transaction lock and before
choosing a mutation. These actor checks do not extend to the eventual driver
dispatch or COMMIT. Before acknowledging a committed change, the service
retires incompatible target leases and invokes their cleanup callbacks.
After an unknown commit or authority outage it fails closed, invalidates all
tracked leases, and requires a fresh successful durable check. This does not
withdraw an already accepted remote operation nor revoke already-issued
external capabilities. Lease/current checks, timer scheduling, authenticated
routes and readiness inspection are still required in the live wiring.

## Process ownership before admission (unwired)

`prepareOfficeProcessOwnership` synchronously reserves one original bound
database and its exact [committed strict registration](office-authority-schema-attestation.md#original-strict-layout-registration-ownership-unwired).
The binding retains its original issuer, owners, role method and clocks.
Ordinary subject repository use, including work still in progress, precludes
the claim. After a claim, even a previously retained ordinary method refuses
work. The frozen handle exposes only `start()`, `ready` and `close()`.
The application never constructs or starts it. Its status is private and
does not change the deployment readiness endpoint.

Explicit startup requires a fresh pinned sole observation followed by an
actual empty subject batch within ten seconds of the observation attempt.
One three-second interval skips ticks during an outstanding round. Only
a new positive receipt before both the old deadline and the attempted
deadline renews ownership. An initially busy registration refuses startup.
Later contention retains only the old proof. A busy local subject batch
or a valid batch superseded by an owner change retains only independently
current subject health. The obsolete result renews no deadline. A rejected
or malformed result still retires the process. Neither subject reads nor
owner changes can extend the process deadline.

The managed service checks these independent deadlines during lease,
handoff, operation and mutation decisions, including after callbacks.
The original bounded executor also checks the process at actual statement
and COMMIT dispatch and before accepting the final response. Loss of
ownership, a clock fault, a health gap or closure permanently retires this
instance even if timer delivery is delayed. Ordinary authority retains its
separate recovery behavior.

Closing cancels the local timer, retires the authority, stops the strict
reservation and closes the witness. The caller still owns the database and
any deliberate never-exposed release. A timed-out operation can leave hidden
work in flight. Release requires the still-open original binding and actual
quiescence. An uncertain dispatched subject COMMIT keeps release ineligible
even after the driver settles. This includes a potential enrollment or
change whose final acknowledgement was withdrawn during retirement.
Preserve the possible orphan for verified
offline recovery. Never replay that operation or infer revocation from a
local refusal. Verification of live room and transport drain remains separate.

## Exact-lease operation fence (still unwired)

An ordinary accepted lease intentionally remains active until retirement or
its bounded freshness expires. That lease alone is not authorization to
start a new provider request or serialize a sensitive asynchronous result:
an owner change can already have committed while its response is still
pending. New capability work must capture a separate operation fence through
the exact acquired lease. No subject string or token claim can create one.

A local owner change advances the operation boundary at dispatch (including
later CAS conflicts or no-ops), not just on acknowledged success. No new
fence is available during a pending change; any earlier fence remains
invalid afterwards, even for an unaffected ordinary lease. Unknown changes,
shutdown, role/lease retirement, and authority-health gaps also invalidate
fences. A fresh explicit operation on a still-eligible lease may capture a
new fence after a completed change; never reuse an older proof or retry an
unknown external mutation. Each fence has immutable wall and independent
monotonic deadlines (at most 30 seconds, bounded by the signed expiry),
requires the exact lease's current freshness, and cannot be renewed or
revived. Release it when that specific operation finishes; releasing one
fence does not release the ordinary socket lease. The authority retains no
additional per-operation registry, and callers must bound their outstanding
work and guard each dispatch, awaited proof/result and final synchronous
serialization. No database lock spans external network work.

Ordinary socket admission and the one-use company sign-in handoff retain
their existing contracts. Already dispatched remote requests cannot be
recalled, and this process-local fence makes no cross-process or upstream
provider revocation claim. Future Calendar/managed-media and HTTP wiring
must enforce the relevant operation fence through their own exact durable
and recipient checks. This slice alone does not enable any integration.

## Optional stamped company handoff seam (still unwired)

The JWT service accepts paired private authority revision/login claims on a
canonical OIDC subject only. These are signed, not secrets: the token holder
can decode its payload, but the claims never appear in separate public
profile/roster DTOs or logs. Existing unstamped non-enterprise tokens still
round-trip unchanged.

An explicitly injected authority captures a short-lived private epoch at the
verified provider callback but does not enroll a subject, write a profile,
or sign a token before the initiating tab proves its one-use handoff.
The receipt is refused after any local owner change or authority-health gap,
even an unrelated change: repeat the verified sign-in. External database
writers and multiple app processes are not supported by this local fence.
After the tab proof, prepare admission before saving the profile and re-read
exactly that prepared revision after the awaited save. The original handoff
epoch must still be current after each await and at final delivery. The provisional signed token remains internal until
that exact lease, handoff deadline, current role and admission policy are
confirmed. Keep the provisional lease and one-use handoff through the
actual HTTP serializer's synchronous delivery closure; it rechecks both
immediately before JSON serialization, exposes no token in the pending result,
and releases/discards exactly once on success, refusal, cancellation or timer
expiry. No microtask boundary occurs between this last guard and res.json. A disabled or
re-enabled subject cannot acquire a new revision from an old handoff.

No caller in the application container injects this seam yet. The HTTP and
room authorization gates, readiness, schema inspection and capability policy
remain prerequisites; this is not permission to activate a partially enforced
enterprise deployment.

## Remaining implementation and acceptance

Wire durable reads into fresh certified OIDC admission before minting a signed
private authority revision and login owner. Reject older tokens lacking that
revision in enterprise mode after a deliberate reauthentication rollout. Check
current role and authority revision at every HTTP authentication boundary and
live room admission; never expose private revisions in public DTOs. A
single-process running office must invalidate affected room ownership and
future capability issuance before acknowledging an owner change, bound
cache freshness and fail closed on authority loss. Use expected revisions
and revalidate after asynchronous work; an uncertain database commit must
be reconciled by reading current authority, not blindly retrying.

The separate managed media (#93) and Calendar grant lifecycle (#120) must
enforce their own authority and stale completion gates, or be unavailable
in enterprise mode until corrected. Session deadlines and local room
retirement do not revoke already-issued upstream capabilities. Multi-process
revocation coordination requires its own tested deployment contract. The
zero-config and unprofiled office workflows are not changed by this storage
slice.

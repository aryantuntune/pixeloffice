# Office authority schema attestation (unwired)

The read-only probe is one prerequisite for an enterprise deployment. It is
not a migration command, an admission decision, or a claim that an office is
ready for enterprise traffic. It never creates a relation, inserts a subject,
allocates a sequence value or repairs/rewinds data.

The operator must apply the separately reviewed `server/db/office-authority.sql`
migration in the intended persistent PostgreSQL schema. Configure an explicit
lower-case schema name and pin `search_path` to that schema followed by
`pg_temp` on **every** application connection (implicit `pg_catalog` is searched
first; temporary relations cannot shadow the intended persistent relation).
The probe rejects extra schemas, an actual temporary namespace, ambiguous
lookup, or a nonpersistent/system schema. It matches the reviewed PostgreSQL
catalog shape, not just names or the existence of similarly named indexes.

It verifies the three typed, non-null columns, exact immediate primary/unique
keys, validated length/positive revision checks, no RLS/policy/rule/trigger or
partition/inheritance, and the owned non-cycling bigint sequence with unit
increment and cache one. Runtime privileges must include schema USAGE,
SELECT/INSERT/UPDATE on the authority table, and USAGE **and SELECT** on the
sequence (SELECT is required for the nonmutating `is_called` inspection). No
CREATE or migration privilege is required by the probe. This is a required
capability check, not a proof of least privilege: an overprivileged owner or
superuser might satisfy it. Use a restricted runtime role, a separate migration
owner, and do not grant runtime schema-creation/ownership or sequence-rewind
capabilities unless a separately reviewed deployment policy requires them.
The catalog attestation targets the reviewed PostgreSQL 16 CI fixture; other
major versions require their own exact catalog/migration acceptance results.

The caller must perform the query sequence in a checked-out transaction
with bounded pool checkout, statement and lock deadlines. It reads the
highest current revision in bigint order through the unique index (not the
cast text representation), then the sequence state
without calling nextval, and checks the same database/role/schema/table/
sequence identity again. Legitimate gaps from aborted transactions are fine;
a next revision that would be reused, or exhausted revision space, fails
closed. A catalog/permission/query failure returns a generic result, without
database or role identifiers.

This attests one connection and the currently visible schema. A future
runtime must enforce the same pinned connection policy and revalidate
readiness, and must not silently fall back to memory or bootstrap the
authority relation. The probe does not establish historic sequence safety
after a manually truncated/restored table, validate every row's IdP identity,
or certify external DDL/sequence writers or multi-process operation.

The disposable PostgreSQL acceptance suite uses only a literal-loopback
explicit `TEST_DATABASE_URL`, an exact migration hash and private per-case
schemas inside rolled-back transactions. Never point it at a production or
shared database.


## Binding the original enterprise database pool (unwired)

The separate `prepareBoundOfficeAuthorityStorage` composer takes only the
existing genuinely strict enterprise `Database` instance. A private
checkout capability is minted from that original pool at construction; a
legacy or structural substitute cannot select it. The composer does not
parse an alternate DSN, create a pool, change a role/search path, listen,
bootstrap authority, enroll users, start timers, call an IdP or activate
routing. No runtime caller selects it yet.

The future trusted caller must supply the intended database, role, exact
lower-case private schema (not public/system), issuer, and the exact
issuer-bound owner list from the same role policy used by sign-in.
A checked-out read-only initial transaction verifies the original
connection's database/current and session role, PostgreSQL 16 version,
namespace/search path and absence of even an existing temporary namespace.
It inspects the real ready user schema and the unmodified authority catalog
shape on that same transaction. Both inspections require actual typed
catalog evidence (not coerced text/numeric booleans or malformed OIDs),
with state-consistent physical identity for legacy/restricted/ready user
schemas and exact positive sequence progression. The binding needs ready
users, verifies both table/owned-sequence identities
and confirms a second exact compact receipt before acknowledging startup.
The original boolean attestation API remains unchanged. OIDs and role/schema
identifiers remain internal, rather than a public readiness response.

Every later repository transaction checks the same database/role/PG version,
original path and schema/table/sequence OIDs, including both identity and
authority relations, before any private reads or mutations. It checks their
required runtime privileges, not proof of least privilege. An object or
connection substitution, mismatch or error fails closed; it does not switch
to a different schema, retry an unknown write, or re-attest changed storage
automatically. This compact runtime receipt does not repeat the full
catalog/sequence/progression scan on every request and does not certify an
in-place administrator DDL/sequence change, a restored/other cluster with
coincidental OIDs, concurrent external writers or multiple app processes.
An operator re-attestation/single-process lifecycle and the same reviewed
pin on the rest of the shared application's checkouts remain prerequisites.

Checkout, statements, trusted callback work and COMMIT share one guarded
eight-second monotonic budget, with checks before/after asynchronous work;
a delayed timer cannot turn a stale receipt into success. The existing
short PostgreSQL lock/statement bounds are retained. At most 64 outstanding
reservations include driver promises or callbacks which have timed out
locally but not actually settled; capacity fails closed, never evicts a
pending one. The locked pg 8.21 JavaScript driver must prove an idle ReadyForQuery
status byte `I` and actual `readyForQuery === true` when checked out, before
any SQL. The byte reports the last ReadyForQuery only; the version-pinned
JS property additionally rejects a previous borrower who returned a socket
with a query still in flight. Require `T` and readiness after BEGIN and
before/after every in-transaction query, and `I` after confirmed COMMIT,
before returning a receipt or recycling. Missing/invalid/dirty evidence
destroys the exact checkout without BEGIN/ROLLBACK/COMMIT on a previously
dirty socket. This is a check against accidental prior-borrower leakage,
not a guarantee against arbitrary malicious use of a stale in-process
client reference. A late checkout is destroyed once without issuing SQL; a
failed, uncertain, or timed-out checked-out transaction is destroyed
without queuing rollback/extra queries or recycling a possibly unfinished
transaction. Only an explicit driver `COMMIT` command response within the
budget confirms a result; `ROLLBACK` or lost/late replies are unavailable,
including an already committed write whose confirmation was lost. Destruction
does not claim an already dispatched COMMIT was undone. A later explicit
fresh authorized read must reconcile current state. Closing this binding
synchronously refuses new work and ends its local attempt ownership; the
shared Database pool remains owned by its caller.

The additional mandatory PostgreSQL 16 hosted suite uses a dedicated
fixture database and roles with private schema and original role-level
search-path settings. It verifies the real strict Database pool, both
reviewed migrations, no allocations on startup attestation, role/path/temp
and object substitutions, prior dirty and in-flight borrower transactions
whose unrelated sentinel must never commit, actual committed-write receipt
loss and late checkout cleanup. Synthetic fixtures inject delayed callbacks/driver
responses and malformed evidence without real provider or production data.

## Current own layout-registration observation (unwired)

`prepareObservedOwnRegistration` claims one observation handle on a genuine
bound authority storage object and the exact active `VersionedLayouts`
coordinator on its original strict enterprise Database object. Matching DSNs,
a structural store, an independent pool, a legacy/memory store, or the
injectable authority test binding do not qualify. One claim per original
binding and per concrete local registration is irrevocable, even after
closing/loss. The handle has no raw process UUID, DB identifier, role or OID
fields. The internal layout claim passes its private synthetic/actual UUID
only as a parameter to the trusted bound query callback; an arbitrary
in-process callback is not a trust boundary and must never be exposed by
a route, DTO, public handle or diagnostic. Its `locallyOwned()` predicate is
only the exact coordinator/binding lifetime, NOT proof of sole durable
registration. Nothing invokes this
handle in the runtime, and no registration is created, removed or changed
by the observation.

Every explicit `observe()` uses the original bound executor's bounded
read-only transaction and exact compact database/session role/schema/user
and authority relation receipt. It first attempts the existing serialized
layout advisory transaction lock in a separate READ COMMITTED statement;
a busy lock yields **busy**, never a cached successful observation or a
queued wait behind publication. The current qualified
`office_layout_processes` relation is strictly attested as the reviewed
ordinary permanent built-in heap one-column UUID primary-key catalog, with required
SELECT/namespace privileges and no extra behavior, RLS, temporary shadow,
index, dropped column, rewrite, inheritance, or trigger. The verifier takes
a short qualified ACCESS SHARE NOWAIT lock on that already-attested
relation, rechecks its exact shape and table/primary-index identities under
the lock, then reads only a bounded boolean aggregate over at most two
rows. No registration UUID (including other process tokens) is returned
from SQL. A false result means **not sole**; it does not diagnose which
other/missing registration exists. Before a positive result the registry
shape and both OIDs are checked once more AFTER the row observation:
ACCESS SHARE allows some in-place DDL such as a concurrent administrator
CREATE INDEX. This last catalog receipt narrows the observation boundary,
not a guarantee against changes after that receipt. The original bound
identity is checked again under the held locks. An unexpected relation lock conflict fails
closed, rather than waiting behind administrator DDL. Only a positive
confirmed COMMIT, with the exact local coordinator/binding still active,
may return **sole** for that observation.

The first successful observation pins the CURRENT table/primary-index
OIDs. Later incompatible shape, replacement or confirmed not-sole
observation, storage/unknown COMMIT, lost local lifetime or close retires
the witness permanently; no late receipt can revive it. Known advisory
busy is distinct, permits a later explicit observation, and contributes
no new proof. There is at most one in-flight attempt, no timer or polling
here. Terminal loss does not change the layout repository's status or
remove its registration. Its already-confirmed own token can still be
released through the existing separately verified transport/drain path.

**This is not original registration provenance or an authorization
lease.** A same-shape registry replacement copying the UUID BEFORE the
first observation may pass; AFTER the first confirmed observation a
different table or primary index OID is terminal. It is a point-in-time
observation serialized with cooperating layout writers, not evidence that
a second process cannot register afterward. Existing shared layout
initialization remains unchanged. It does not certify past/in-place
administrator DDL, external writers, restored/other clusters, or malicious
in-process use of trusted private seams. Enterprise activation still
requires a strict, exclusive initializer that captures the original
registry receipt during the same confirmed registration transaction,
drains older deployments, and an independently reviewed lifecycle/
authority-use fence. This slice adds no startup gate, route, claim,
credential, provider or readiness policy.

## Original strict layout-registration ownership (unwired)

A separate, **non-admitting** strict initializer accepts the genuine bound
storage and the concrete, never-started VersionedLayouts on its exact
original strict database. It consumes both reservations synchronously before
seed parsing, checkout or asynchronous callbacks. Matching configuration,
a second Database with the same DSN, a structural store or test binding,
an ordinary initialization (even failed), prior observation, or duplicate
claim are not a substitute. The strict owner cannot call ordinary initialize
or ordinary release. It has no activation or drain-assertion API and
cannot admit rooms. The returned immutable snapshot is not a login or
readiness result.

One existing bounded read-write transaction checks the original connection
identity, attempts the shared layout advisory transaction lock in a separate
READ COMMITTED statement, attests the reviewed qualified registry catalog
and SELECT/INSERT/DELETE privileges, takes the short write-conflicting
SHARE ROW EXCLUSIVE NOWAIT relation lock, then checks that exact relation
and primary-index identity again. A bounded empty-registry check precedes
*all* geometry or registration mutation. Any existing token, busy lock,
incompatible active layout, missing schema or unavailable evidence refuses
admission; no seed replacement or automatic cleanup. The same transaction
uses the shared strict existing active/empty/seed policy, validates actual
SELECT/INSERT commands and counts, and for a new seed requires exact
canonical active and draft readback, including the real relational draft
ID, name and canonical bigint revision, not values derived only from JSON.
Normalize only the expected parsed seed to JSON storage representation (such
as a legal negative zero); the actual stored comparison remains exact. Only then inserts the private exact
own UUID, requires exactly one INSERT and one sole-membership result,
and re-attests the original registry and bound database identity under
the held locks. The process UUID only enters the trusted internal SQL
callback; it is not exposed by the handle or diagnostics.

The original registry relation/primary-index receipt is captured inside
that transaction, not first pinned during a later observation. All parsing,
snapshot copying/validation and handle construction complete before the
exact acknowledged COMMIT; the final local promotion is synchronous.
A local stop before actual COMMIT dispatch refuses publication/ownership.
If a positive confirmed COMMIT follows local cancellation, the caller
receives only stopping, never-exposed ownership (not active office admission).
A missing, late, failed or uncertain COMMIT does not authorize adoption;
preserve a possible orphan for explicitly verified offline recovery.
No automatic retry or deletion, and no fallback to other database/memory.

The sole-observation handle is initially pinned to the original receipt.
Even its first observation refuses a same-shape registry replacement
copying the old token. This narrows provenance to the confirmed transaction,
**not a distributed lock, continuous sole-ownership lease, or protection
against arbitrary external DDL/writers after COMMIT**. Competing strict
initializers serialize/refuse through the shared lock; older ordinary
code can still share starts and is unsupported alongside this future
strict runtime. Drain old deployments, prepare the reviewed schema using
the existing operator migration/backup workflow, and do not turn on runtime
authority based on this receipt alone.

The strict handle can stop and release only its own **never-exposed**
registration. The existing ordinary coordinator/transport API remains
unchanged. It closes its witness, lets a bounded in-flight observation
settle, uses the same still-open original binding and lock, rechecks pinned
registry/database and exact qualified one-row DELETE and confirmed COMMIT.
A replacement, absent token, missing privilege, unavailable or uncertain
release is terminal, never a retry or unpinned delete; unrelated UUIDs
remain untouched. A later private [managed claim](office-authority.md#process-ownership-before-admission-unwired)
also requires verified subject-work quiescence before release. Live
transport drain and admission remain separate review gates. No production
scheduler, migration, provider or live-session activation is enabled.

# Enterprise Calendar grant storage, first isolated slice (#120)

This change is **not mounted or enabled at runtime**. Calendar HTTP consent,
browser proof, live authority/composition, cached access-token invalidation,
presence cleanup and actual provider acceptance remain separate gates. The
legacy token store/adapter and zero-configuration demo are unchanged. No
production migration, provider authorization or revocation is performed.

## Explicit durable storage contract

Apply the reviewed `server/db/office-calendar-grants.sql` manually, in a
transaction in the already attested private persistent office schema **after**
`office-authority.sql`. Verify that the current schema resolves to the intended authority table.
A cross-table foreign key would add internal RI triggers to the authority
table, which the existing exact authority attestation deliberately rejects.
This slice instead enforces cross-table binding with the current authority
row lock and revision in the same transaction; it does not weaken the
existing attestation. A dedicated catalog/privilege attestation
for this table, index and constraints is still required before
wiring startup or capability readiness. No automatic schema mutation. Use a
bounded PG pool with verified TLS and only reviewed runtime grants; runtime
grant methods require SELECT and the DML/row-lock privileges used by these
transactions. This migration is single-office per schema; it is not an
organization-sharing/multi-tenant or multiprocess deployment certification.

The stable canonical company subject (issuer + exact IdP subject, **never
email, room ID, session ID or client profile**) keys one grant row. The DB
schema is the office namespace and the codec additionally requires an explicit
immutable office namespace. A current accepted Calendar grant is subject-wide,
not specific to a browser tab. Every mutation locks the durable authority
subject and then the grant row, checks the enabled current revision, and
performs the compare/update within the same short PG transaction.
The authority UPDATE and the grant mutation serialize on that subject.
A disabled subject or an authority revision change makes the old grant
unreadable and removes it from the connected index without needing a cached
logout callback. Re-enable requires explicit new consent. No stale encrypted
grant is reattached to the new revision; old row material is overwritten only
on a fresh authorized enrollment. No runtime authority DELETE exists. An orphan (for example from an
unsupported external deletion) is inert; a re-admitted subject gets a fresh
monotonic authority revision, and the old grant is never restored. Retention
and purge policy require separate operator review: coordinated backup/restore
of authority table, revision sequence and grant table from one consistent
snapshot; never roll back the sequence alone or reuse old revisions. Purge
only through a reviewed maintenance transaction with admission closed and
exact subject/revision verification, not an automatic delete on an uncertain
store/authority read.

Three independent opaque versions have distinct purposes:

- **state version:** CAS for current connect/disconnect intent and UI status.
  Every mutation creates a new state version. A stale disconnect conflicts;
  it cannot silently delete a newly accepted or newly pending grant.
- **pending intent ID and private initiating office login:** the latest
  successful CAS enrollment replaces the earlier pending intent. A callback
  can install only the exact current pending intent owned by its initiating
  login, before its signed-owner and short intent expiry. A retired/cancelled
  attempt cannot delete an already accepted grant. An existing accepted grant
  remains available while new consent is pending.
- **accepted grant version:** adapter access-token and event-cache identity.
  It changes even if a provider returns the same refresh token. Conditional
  provider rejection retirement affects only this exact accepted version,
  retaining a newer pending intent; it cannot delete a replacement grant.

A successful CAS is the intent ordering point. On concurrent starts using
the same old status version exactly one succeeds and the other must re-read
and retry; no automatic overwrite of the first. The future consent service
must additionally retire superseded process-local browser attempts at request
entry, ensure the browser/tab proof is single-use, and bind the owner lease
to the initiating login's local logout and monotonic attempt deadline.
The persisted intent is a private fence, **not** a restart-resumable callback
or browser proof. A restarted service demands a fresh explicit attempt.
There is at most one pending slot per admitted subject, not a growing attempt
history.

The transaction adapter rechecks the exact owner/proof guard after awaited
queries and directly before dispatching COMMIT. If known retired before
COMMIT dispatch, the write rolls back; a grant already committed from a
current valid explicit consent belongs to the subject, and ordinary logout
must not remove it. Loss of a commit response is an uncertain outcome:
do not automatically retry; re-read the durable state. A later runtime
HTTP handoff must revalidate authority immediately before serialization.
External direct writes or multiple independent authority processes are not
certified.

## Encryption and migration

The new v2 envelope uses AES-256-GCM, random nonce, SHA-256-derived key and
authenticated associated data containing stable office namespace, subject,
authority revision and accepted grant version. It only stores the private
refresh token, optional bounded scope and connection timestamp, encrypted.
Malformed, plaintext, v1 legacy, wrong-key, wrong-namespace or tampered
records are unavailable, not unconnected. Grant tokens and private intent
login IDs are not serialized to UI, logs or the connection index. Key setup
requires a reviewed operator-managed high-entropy secret (at least 32 bytes;
length is not a measure of entropy); no silent fallback. Do not generate or
provision a live key through this module. Rotation requires explicit reviewed
re-encryption under the new key or local grant reset plus fresh consent;
wrong keys are not silently overwritten. No migration of unverified legacy
Redis grants (including plaintext or email-bound data). Legacy operation
remains unchanged until separately reviewed cutover.

The connected index is a bounded query of the **same accepted grant row**
joined against the current enabled authority revision, not a separately
mutable set. Pagination bounds the raw candidate page before the authority join, then
returns only eligible subjects and advances the private cursor over stale or
orphan candidates. A page with zero usable subjects can still have a next
cursor. The candidate limit and short statement timeout bound a failed scan;
physical query planner work is not promised. The stable subject cursor is
private, never a public list. A bounded full-census consumer must
treat incomplete/unavailable scans as unknown; this is not a cross-page
snapshot guarantee. The adapter must fence every cached bearer/event version
and conditional retirement against current storage and local authority;
ordinary login/logout is not Google token revocation. A request already
handed to an external provider cannot be recalled. No third-party disconnect
or provider-side revocation claim.

## Verification

Unit tests exercise strict AES-GCM identity/version binding, malformed/wrong
keys, pending replay and stale CAS, local guard retirement, stalled-wall
expiry and sanitized uncertain COMMIT at the scripted query boundary. The
new seven-case disposable PostgreSQL 16 fixture is mandatory in
`postgres-contract` CI (zero skipped): preserved unchanged authority attestation, inert orphan/re-admission and
bounded cursor, real accepted-vs-pending atomic CAS,
multi-connection contention, offboard/re-enable and paged index, rollback
on held owner retirement, and corrupt encrypted grant failure. It uses only
the dedicated synthetic authority test DB, not application configuration.
Do not claim live SQL acceptance until that exact hosted gate actually passes.

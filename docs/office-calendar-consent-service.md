# Enterprise Calendar consent service boundary (#120)

This is a framework-independent **unwired** coordinator atop the reviewed
subject-owned grant repository and private office authority lease. No runtime
HTTP routes, Google network implementation, client changes, office admission
mode, adapter polling, migration, provider configuration or production
capability has been enabled. The separate verified schema/privilege,
authority refresh, login retirement, route/browser proof and versioned
adapter-consumption gates must all be satisfied before activation.

## Identity, consent and delivery

The trusted future HTTP boundary supplies the **actual** verified signed
company-office session (issuer-qualified subject, revision, login owner, role
and expiry) and observed same-origin HTTPS request context, not any client
chosen subject, email or room ID. The service acquires the existing
`OfficeAuthority` lease and validates its exact private identity, keeping
only necessary verified fields. Runtime must refresh current leases through
the existing bounded authority refresh mechanism; an expired/retired lease is
not silently re-created for an earlier consent receipt. Socket leave is not
logout and does not revoke a subject grant.

- An authenticated start requires an exact durable status version (fresh CAS).
  It produces random browser cookie proof, initiating tab proof, public
  provider state and private durable intent. The provider URL must contain the
  exact opaque state and no bearer/code/client secret. The future route must
  put the browser proof **only** in a secure HttpOnly cookie and return the
  tab proof/state separately to the initiating tab. No refresh token, owner
  stamp, profile email or private grant is present in outward payloads.
- An exact state+browser cookie enters the provider callback once, consuming
  the phase before any awaited work. A short read-only `intentCurrent`
  transaction verifies the current enabled durable authority revision, exact
  initiating owner and unexpired pending intent before provider dispatch,
  and again after the asynchronous result. A local dispatch gate prevents an
  observed start/disconnect mutation from crossing the final check and provider
  invocation. If such a mutation is in progress, refuse with conflict without
  consuming an otherwise valid callback; the future tab can retry explicitly.
  No external network request can be made atomic with a DB transaction:
  an already dispatched request may finish, but a stale or late response must
  not install a grant.
- Provider response grant material is transient, server-only pending
  single-use tab proof. A receipt contains only an opaque state/ticket.
  Finish requires same exact verified owner, cookie, tab proof and ticket,
  consumes the receipt before acquiring another current lease, and installs
  only the exact latest pending intent through the durable CAS. A private
  current lease/attempt predicate is checked by the store after its row-lock
  wait and immediately before COMMIT dispatch. Superseded, expired, canceled,
  denied or malformed attempts do not install a grant.
- Status, begin, callback receipt, accepted-install and disconnect results have
  one-use **synchronous delivery closures**, not pre-authorized DTOs. The
  future route must immediately serialize via that closure and abandon it if
  the response is closed. Recheck current local lease, slot, expiry and relevant
  mutation epoch before serialization. Only explicit status/version fields
  may leave storage. A newer mutation or logout can suppress a stale success
  receipt; caller must re-read status if delivery was uncertain.

Each start, callback, finish, status and disconnect captures its own short
exact-lease operation fence before the sensitive durable/provider work and
retains it through synchronous response delivery. A local owner change
invalidates earlier operation proofs at dispatch, including before a held
COMMIT reply is acknowledged; a completed unrelated or no-op change never
revives an old result. The pending browser consent still lasts up to 180
seconds on the original exact live lease, and a delivered receipt has its
separate 30-second lifetime. Neither is permanently tied to a completed
start or callback operation fence. A subsequent **explicit** callback or
finish captures a new fence with the exact owner/durable proof; no callback
exchange or mutation is automatically retried. If a callback cannot capture
an operation during a pending authority change, it does not dispatch or
consume the provider code. An old in-flight proof or result is not reused.
An already dispatched external operation cannot be recalled, and no
cross-process or provider-side revocation guarantee is implied.

The latest *successful authorized durable CAS* orders starts. Concurrent
starts from one old status version conflict rather than silently overwrite;
a delayed older successful or uncertain response cannot evict a later proven
valid intent. Short synchronous dispatch/commit phases may refuse overlapping
operations with conflict/retry. Wrong browser proof, wrong initiating login,
ineligible authority or stale CAS is never an instruction to retire another
valid attempt. Conditional cancellation affects only the exact pending
identity/intent and is best effort: local proof retirement is irreversible
even if the cleanup cannot access the database.

## Bounded lifecycle and uncertainty

- Consent lifetime: 180 seconds maximum, also bounded by the signed session
  expiry; receipt: at most 30 seconds; serialization handoff: 2 seconds.
  Guarded wall and independently monotonic deadlines deny rollback/stall
  revival. At serialization, and before/after each provider exchange await
  and dispatch, check both captured deadlines synchronously, independently of
  timer cleanup scheduling. Provider exchange has a 5-second abort/observation deadline;
  separate bounded storage transactions may finish after cancellation, but
  cannot authorize later provider dispatch or grant installation.
- At most 256 pending attempts (config ceiling 512), two concurrent starts per
  subject, 64 active requests, 64 outstanding delivery receipts and bounded
  exact cleanup calls (config may lower these limits). Capacity refuses new
  work; no eviction of another user's current proof.
- Explicit verified login retirement invalidates only that login's pending
  owner proof and holds a bounded local tombstone through signed expiry.
  Overflow fails closed for this isolated Calendar service (not the office).
  Ordinary logout does **not** revoke an already accepted subject-wide grant.
  A restarted service cannot resume old pending consent. This is not a
  durable per-login JWT logout guarantee across process restart; any runtime
  enterprise policy must account for that separately.
- At the synchronous matched-authority-and-CAS fence inside the storage transaction (only actual changes), after confirmed durable grant change, and on uncertain grant/authority results,
  the injected synchronous private adapter quarantine hook must retire stale
  bearers/events. A stale CAS or known no-op does not mutate the shared epoch
  or discard an otherwise healthy cached grant. Durable-change paths advance
  the shared epoch at the matched mutation fence before the SQL write; the
  storage rechecks current ownership again. Local irreversible proof retirement
  may separately fence pending deliveries while exact cleanup runs. A known
  locked install-intent conflict only consumes the stale local proof: it does
  not bump the shared epoch or issue redundant cleanup against a newer intent. The future adapter still needs exact accepted-grant version
  checks before/after provider operations and cache publication. It must
  never treat the legacy grant store or a missing lease as a certified empty
  calendar. No provider-side revocation, account ownership guarantee beyond
  explicit authorized consent, or multiprocess durability is claimed.
- A lost COMMIT response is unknown outcome, not a failure to be automatically
  replayed. Retire the local proof, quarantine private cache and let an
  authorized later status read reconcile durable state. An authorized disconnect
  that matched the exact durable state retires earlier local consent proofs
  even if its final result is denied or unknown (including rollback). A held
  exchange is aborted and an old receipt cannot later install; best-effort
  cleanup cancels only the exact earlier pending intent, never an accepted
  grant or a later consent epoch. A stale or known no-op disconnect does not
  cancel another valid proof. If a prior accepted grant survived rollback,
  it remains connected until an explicitly authorized later disconnect.
  Local logout cannot
  recall an external provider request or a valid accepted consent already
  committed.

## Verification

Framework-free tests exercise actual `OfficeAuthority` lease reconciliation,
monotonic expiry and retirement against synthetic store and provider seams:
wrong user/session/browser/tab, one-use callback and receipt, stale/uncertain
start ordering, exact durable intent check before and after provider exchange,
held pre-dispatch gate, offboard/logout while exchange or install is awaiting,
synchronous response delivery, stale disconnect, restart, bounded capacity and
timeout, secret-bearing URL and malformed status rejection. The merged
PostgreSQL grant contract remains mandatory; its real tests now assert the
private `intentCurrent` read with old/new/wrong owner and offboarded attempts,
plus an eighth individually named real PostgreSQL case verifies exact
unexpired intent and unchanged durable row across proof calls, and a ninth
verifies the matched-only mutation hook, no-op/stale CAS and owner retirement
before the SQL write.

## Isolated HTTP boundary

The standalone `createCalendarConsentRouter` factory accepts the coordinator, a
signed office session verifier and an exact HTTPS registration. Its synthetic
form-post contract requires the configured authorization endpoint, client ID,
callback URL, response type and response mode. The callback is the only route
that admits a provider origin. The other POSTs require the office origin,
the Calendar request header and an authenticated stamped company session.

Start sends a bounded state-specific browser proof in a Secure, HttpOnly,
host-only cookie and a separate tab proof in the JSON response. The callback
delivers an opaque state and ticket through a state-specific same-origin
channel. A second tab can receive that message. It still needs the original
tab proof, matching signed login and browser cookie to finish. A rejected
finish or stale disconnect leaves a valid attempt available. An accepted
finish and explicit cancellation clear the relevant cookie. Disconnect
changes the local grant only. After an uncertain reply, read status again.

The HTTP fixture exercises the actual signed session, authority and consent
coordinator with a synthetic store and provider. Tests include duplicate
proofs, shared mailboxes, held exchange and delivery, restart, expiry, an
abandoned connection and failed serialization. This factory is unmounted.
Provider compatibility, live browser integration, deployment, polling and
grant migration require separate acceptance.

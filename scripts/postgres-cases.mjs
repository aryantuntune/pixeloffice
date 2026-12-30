// Reviewed conditional cases from Vitest's ancestorTitles and title fields.
// Keep each suite boundary and repeated title. [] means a top-level test.
// Only list cases that require PostgreSQL, never the shared memory checks.
const group = (ancestorTitles, titles) => ({ ancestorTitles, titles });

export const contracts = {
  "src/auth/authority/bound-office-authority-storage.postgres.test.ts": [
    group(["dedicated real PostgreSQL 16 bound office authority storage"], [
      "attests both actual schemas on the strict enterprise pool without allocating a revision",
      "rejects the wrong actual database or login role despite a valid separate restricted role",
      "rejects a real session_user and current_user mismatch before private queries",
      "rejects an actual alternate base search path or expected schema without repinning the checkout",
      "rejects a real temporary relation shadow even when the pinned base path is unchanged",
      "rejects an already-open or failed actual prior transaction before startup SQL and never commits its sentinel",
      "rejects an already-open or failed actual prior transaction before runtime SQL and destroys only that socket",
      "rejects a released actual in-flight query even while its last transaction status byte is idle",
      "rejects a replaced actual authority relation and sequence even with the reviewed catalog shape",
      "rejects a replaced actual users relation and invitation sequence rather than accepting a stale identity receipt",
      "does not acknowledge or replay a real committed authority write whose driver receipt crosses the deadline",
      "retains a real late checkout reservation until exact client destruction and permits a later fresh checkout",
    ]),
    group([
      "dedicated real PostgreSQL 16 bound office authority storage",
      "current own-registration observation (not registration provenance)",
    ], [
      "observes one actual current own registration on the same strict Database without changing it",
      "denies a different genuine Database object with the same DSN and memory/legacy layouts before observation",
      "retires on a confirmed actual not-sole registry and never revives after the other process drains",
      "returns actual advisory try-lock busy without registry queries and re-observes only after release",
      "admits a same-shape copied token before first proof but terminally refuses replacement after the first pin",
      "pins actual primary-key identity independently of the same registry table",
      "refuses actual concurrent in-place index DDL after the locked catalog receipt before membership can confirm sole",
      "refuses actual registry catalog mutation without a data SELECT: extra column",
      "refuses actual registry catalog mutation without a data SELECT: dropped column",
      "refuses actual registry catalog mutation without a data SELECT: extra index",
      "refuses actual registry catalog mutation without a data SELECT: row security",
      "refuses actual registry catalog mutation without a data SELECT: policy without RLS",
      "refuses actual registry catalog mutation without a data SELECT: same-name view",
      "rejects a genuine temporary namespace shadow before any registry observation",
      "rejects a genuine wrong base search path before any registry observation",
      "rejects a genuine wrong current role before any registry observation",
      "fails terminally on an actual NOWAIT relation lock conflict instead of waiting or reading data",
      "local drain during a held actual COMMIT receipt refuses sole and still releases the exact own registration",
      "does not report sole from a real committed read whose receipt crosses its bounded deadline",
    ]),
    group([
      "dedicated real PostgreSQL 16 bound office authority storage",
      "current own-registration observation (not registration provenance)",
      "strict original registration (no runtime exposure)",
    ], [
      "strictly seeds exact canonical active and draft in the same real original registration transaction",
      "allows only one cooperating actual strict initializer and a fresh owner after exact release",
      "denies structural and cross-database strict claims synchronously and consumes exact binding and owner once",
      "refuses existing actual ordinary registration before seed or mutation and never removes it",
      "refuses actual strict advisory lock contention without registered or seeded mutation",
      "refuses actual strict relation lock contention without registered or seeded mutation",
      "refuses actual strict registry write privilege loss before reading membership or mutating",
      "rolls back actual strict seed whose canonical readback was altered by a fixture-only trigger",
      "rolls back actual strict seed when only the relational draft name diverges",
      "refuses actual incompatible active geometry without registering or projecting it",
      "rejects actual strict dirty T checkout before any SQL or prior-borrower commit",
      "rejects actual strict dirty E checkout before any SQL or prior-borrower commit",
      "refuses actual strict original registry replacement before first observation and never deletes the copied token",
      "cancels strict startup before actual COMMIT dispatch and rolls back registration",
      "retains only stopping exact ownership after local cancellation during a held actual committed receipt",
      "does not adopt or automatically remove a real strict committed registration whose receipt is late",
      "strict exact never-exposed release preserves unrelated actual registration and refuses missing own token",
      "never repeats a real exact strict removal after its committed receipt crosses the deadline",
    ]),
  ],
  "src/auth/authority/office-authority-contention.postgres.test.ts": [
    group(["disposable committed PostgreSQL authority transactions"], [
      "serializes real concurrent owner changes and leaves exactly one owner enabled",
      "a rolled-back authority write does not leak an enabled/disabled change or consume its expected revision",
    ]),
  ],
  "src/auth/authority/office-authority-schema.postgres.test.ts": [
    group(["disposable local PostgreSQL office authority schema attestation"], [
      "accepts the exact reviewed migration and preserves fresh and allocated sequence state",
      "rejects malformed authority catalog: nullable enabled",
      "rejects malformed authority catalog: wrong column type",
      "rejects malformed authority catalog: extra column",
      "rejects malformed authority catalog: missing primary key",
      "rejects malformed authority catalog: missing revision uniqueness",
      "rejects malformed authority catalog: incorrect subject check",
      "rejects malformed authority catalog: incorrect revision check",
      "rejects malformed authority catalog: row security",
      "rejects malformed authority catalog: disabled row policy",
      "rejects malformed authority catalog: unexpected trigger",
      "rejects malformed authority catalog: cyclic sequence",
      "rejects malformed authority catalog: cached sequence",
      "rejects malformed authority catalog: unowned sequence",
      "rejects malformed authority catalog: missing sequence read privilege",
      "rejects malformed authority catalog: missing table write privilege",
      "rejects shadowing temporary objects and noncanonical search paths without reading their data",
      "orders actual bigint revisions numerically across digit boundaries and refuses a colliding sequence rewind",
      "refuses a 'rewound' sequence before certifying authority readiness",
      "refuses a 'exhausted' sequence before certifying authority readiness",
    ]),
  ],
  "src/auth/authority/office-authority.postgres.test.ts": [
    group(["disposable local PostgreSQL office authority contract"], [
      "uses an exact, private schema, persists synthetic disable/reenable and rejects stale writes",
    ]),
  ],
  "src/auth/calendar/owned-calendar-grant-schema.postgres.test.ts": [
    group(["disposable PostgreSQL Calendar grant schema attestation"], [
      "pins the actual running PostgreSQL 16 version in both catalog receipts",
      "accepts the exact grant schema and unmodified authority schema without reading or changing private synthetic rows",
      "rejects malformed grant catalog: missing grant relation",
      "rejects malformed grant catalog: extra dropped column",
      "rejects malformed grant catalog: wrong column type",
      "rejects malformed grant catalog: nullable authority revision",
      "rejects malformed grant catalog: unexpected column default",
      "rejects malformed grant catalog: missing subject PK",
      "rejects malformed grant catalog: weakened subject bound",
      "rejects malformed grant catalog: unvalidated ciphertext bound",
      "rejects malformed grant catalog: unexpected cross-table FK",
      "rejects malformed grant catalog: missing connected index",
      "rejects malformed grant catalog: broadened partial predicate",
      "rejects malformed grant catalog: wrong index collation",
      "rejects malformed grant catalog: extra index",
      "rejects malformed grant catalog: row security",
      "rejects malformed grant catalog: policy without current RLS",
      "rejects malformed grant catalog: custom trigger",
      "rejects malformed grant catalog: missing grant update privilege",
      "rejects noncanonical search path and temporary shadows without reading the temporary relation",
    ]),
  ],
  "src/auth/calendar/owned-calendar-grants.postgres.test.ts": [
    group(["disposable PostgreSQL owned Calendar grant contract"], [
      "installs both reviewed migrations while preserving the unchanged exact authority schema attestation",
      "skips orphan candidates with a bounded cursor and never reattaches an old grant after fresh admission",
      "proves exact unexpired owner intent without mutating the real durable grant row",
      "invokes the real mutation fence only for matched changes and refuses a retired owner before any write",
      "atomically binds accepted grants to stable subject and latest owner-specific intent, denies stale disconnect",
      "atomically excludes disabled and superseded authority revisions from grants and paged index",
      "rolls back a real grant write when the initiating owner retires before commit dispatch",
      "serializes actual concurrent grant intent CAS through the durable authority subject lock",
      "fails closed when encrypted storage is corrupted, never accepting plaintext as a legacy migration",
    ]),
  ],
  "src/deployment/admission-gate.test.ts": [
    group(["standalone admission gate"], [
      "blocks actual HTTP, matchmaking and raw websocket upgrades until ready permit, then allows a signed synthetic room join",
      "a lingering open permit cannot expose an internally unready restarted office",
    ]),
  ],
  "src/deployment/runtime-readiness.postgres.test.ts": [
    group([], [
      "drops and stalls already-open PostgreSQL streams, closes ready admission and recovers only on a fresh real probe",
    ]),
  ],
  "src/deployment/startup-durable.postgres.test.ts": [
    group(["actual durable enterprise startup under held PostgreSQL resources"], [
      "refuses held migration startup before listening",
      "refuses held identity startup before listening",
      "refuses held layout startup before listening",
    ]),
    group(["actual durable enterprise listener bind failure"], [
      "refuses an occupied port, retires its own registration and successfully retries with sole authority",
      "preserves an unrelated confirmed process token on occupied-port startup failure",
      "retires its own registration after a synchronous invalid listener port exception",
    ]),
    group(["actual durable enterprise startup without a Calendar consumer"], [
      "company-only durable startup with disabled Calendar never connects to Redis",
    ]),
    group(["actual durable enterprise requested static entry"], [
      "refuses a static entry removed during held migration, retires only its own registration before any bind",
      "serves the exact readable static entry and preserves API routing and explicit API-only startup",
    ]),
  ],
  "src/maps/layout-processes.test.ts": [
    group(["offline registration inspection"], [
      "keeps registrations after connection loss in postgres",
    ]),
  ],
  "src/maps/layout-repository.contract.test.ts": [
    group(["layout repository on a disposable PostgreSQL database"], [
      "refuses to create any draft until seeding and snapshots the seed before waiting",
      "rejects a metadata downgrade even at the right draft revision",
      "checks occupied positions and rejects missing or asynchronous snapshots",
      "checks an occupied portal against the actual candidate including its floor",
      "initializes once and keeps edited geometry private across reopen",
      "round-trips valid own prototype-like anchor groups through draft and publication",
      "preserves the furnished starter and opaque legacy identities",
      "rejects unsupported submitted layout fields before replacing any draft",
      "refuses to read or replace incompatible stored drafts and preserves CAS precedence",
      "does not replace or expose an explicitly unsupported stored schema version",
      "refuses incompatible historical restore without projecting or overwriting its document",
      "refuses incompatible active startup without registering a process",
      "refuses a null active document as unreadable rather than serving a replacement seed",
      "checks current stored active before new publication and reconciliation while keeping receipt replay metadata-only",
      "refuses a corrupt published envelope without admitting or adding a process registration",
      "checks canonical legacy defaults against metadata rather than discarding legacy document data",
      "allows unfinished geometry in a draft while rejecting unplayable publication",
      "serializes two editors and rejects stale creates, overwrites, restores and publishes",
      "commits and preflights only once on a duplicate request, including after restart",
      "arbitrates different plans against a single active revision",
      "restores to a new draft only and retains ten earlier documents plus the latest per plan",
      "installs the same furnished snapshot after losing a successful publish response",
      "releases the transaction after failed preflight without consuming the receipt",
      "keeps the entire previous snapshot visible during a failed write",
      "refuses to seed a partially initialized store",
      "allows shared draft work and identical receipt replay but only one process can publish",
      "never assumes it is the owner when only a different token survives",
      "requires valid revision counters and an operation ID",
    ]),
    group([], [
      "takes its baseline after a concurrent COMMIT and waits for registration acknowledgement",
      "a lost registration reply leaves the token in place and never grants admission",
      "serializes recovery after a lost acknowledgement when the server committed",
      "serializes recovery after a lost acknowledgement when the server rolled back",
      "rejects real T layout checkout before read or transaction SQL and discards only that socket",
      "rejects real E layout checkout before read or transaction SQL and discards only that socket",
      "rejects real in-flight I layout checkout before read or transaction SQL and discards only that socket",
    ]),
  ],
  "src/persistence/maintain-users.live.test.ts": [
    group(["isolated user schema maintenance"], [
      "verifies fresh and repeated bootstrap, check and repeat apply",
      "keeps the old contract until manual migration and requires fresh attestation after",
      "restores uniqueness without changing rows, disables shared addresses and can resume",
      "withholds readiness for missing default role and makes no implicit repair",
      "withholds readiness for different role and makes no implicit repair",
      "withholds readiness for missing creation time and makes no implicit repair",
      "withholds readiness for missing update time and makes no implicit repair",
      "withholds readiness for unexpected required input and makes no implicit repair",
      "withholds readiness for unexpected check and makes no implicit repair",
      "withholds readiness for rewrite and makes no implicit repair",
      "withholds readiness for insert trigger and makes no implicit repair",
      "withholds readiness for restricted maximum and makes no implicit repair",
      "withholds readiness for unexpected start and makes no implicit repair",
      "withholds readiness for exhausted counter and makes no implicit repair",
      "refuses to migrate an incompatible legacy insert contract",
      "checks the next issued number against committed clears without allocating one",
      "reads only selected, currently attested addresses in one statement",
      "handles racing writes and late clears on separate connections",
      "rejects wrong relation without adopting or dropping the object",
      "rejects nonunique without adopting or dropping the object",
      "rejects wrong key without adopting or dropping the object",
      "rejects predicate without adopting or dropping the object",
      "rejects constraint without adopting or dropping the object",
      "rejects different collation without adopting or dropping the object",
      "rejects competing uniqueness without adopting or dropping the object",
      "rejects ambiguous replacement without adopting or dropping the object",
      "refuses the wrong target, a competing path and a shadow table",
      "detects old bootstrap returning on a new schema and a changed generation sequence",
      "rejects a changed table identity and a same-named index on another table",
      "times out on a held table lock without changing the table",
      "times out on a held advisory lock without changing the table",
      "rolls back a failure after preparing the new index and before retiring the old one",
    ]),
  ],
  "src/repositories/postgres-user.live.test.ts": [
    group(["disposable PostgreSQL fixture"], [
      "places the verified table before a same-name temp table",
      "refuses a schema collision without adopting the previous namespace",
      "recovers from both an assertion failure and an aborted transaction after insert",
      "keeps concurrent contracts with the same user ID independent",
      "refuses a role with no database CREATE privilege",
    ]),
  ],
  "src/repositories/user-repository.contract.test.ts": [
    group([], [
      "PostgresUserRepository contract requires a disposable TEST_DATABASE_URL",
    ]),
  ],
};

// This file registers one explicit skip in a normal run. PostgreSQL registers
// the shared repository contract in its place, alongside the memory contract.
export const repositoryFile = "src/repositories/user-repository.contract.test.ts";
const repositoryTests = [
  group(["UserRepository contract: PostgresUserRepository"], [
    "returns null for an unknown id",
    "initializes once and reads the winning profile without replacing saved edits or contact",
    "updates only supplied fields when one tab has stale display defaults",
    "saves and reads a user back by id",
    "save returns a copy, not the caller's object (no aliasing)",
    "upserts: saving the same id updates fields instead of duplicating",
    "all() returns every saved user",
    "never lets a profile edit inject a destination and returns the stored profile",
    "keeps identical subjects in separate namespaces with the same delivery address",
    "rejects earlier or replayed completions even after a clear",
    "preserves profile changes in either order and isolates identities",
    "rejects malformed versions and destinations without a partial save",
    "all() is empty on a fresh repository",
  ]),
];

// The original PostgreSQL gate checks these groups by exact title fragments.
export function titleMarkers(file) {
  return [file, contracts[file].flatMap(group => group.titles)];
}

export function contractCases(file, live) {
  const groups = live && file === repositoryFile ? repositoryTests : contracts[file];
  return groups.flatMap(({ ancestorTitles, titles }) =>
    titles.map(title => ({ ancestorTitles, title })));
}

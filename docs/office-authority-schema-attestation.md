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

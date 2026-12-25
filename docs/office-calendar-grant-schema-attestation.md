# Read-only enterprise Calendar grant schema attestation (#120)

This is an isolated **unwired** probe for the separately reviewed
`office-calendar-grants.sql` migration. It performs only two bounded catalog
SELECTs on a checked-out PostgreSQL transaction, returning a coarse readiness
result. It does not read grant rows or ciphertext, contact any provider, mint or
validate office tokens, change tables, install constraints, create or alter
roles, or provision encryption keys. It is not enabled by any runtime or
startup path. The existing exact subject-authority schema/sequence probe must
separately pass on the intended office connection.

The catalog proof requires the exact eight reviewed columns (types, order,
nullability, no hidden/dropped/extra columns, defaults or generated fields),
ten validated CHECK expressions plus the single immediate subject primary
key, and two exact persistent B-tree indexes (subject PK and the C-collated
partial connected-subject index). It rejects an additional FK or any unexpected
custom or internal trigger, rule, RLS/policy, inheritance/partitioning, index,
non-deterministic text collation, or noncanonical namespace/search path.
No broadening of the prior authority-table trigger restrictions is involved.
Object IDs for database, connection role, office schema, both tables, and
each index must match in both catalog observations.

Use the reviewed private persistent schema and same migration owner as the
authority table. The runtime role requires schema USAGE, grant SELECT/INSERT
/UPDATE, and authority SELECT/UPDATE for exact row locks. The probe attests
required privileges, **not** absence of excess privileges, operator integrity,
least privilege, key setup, row validity, external schema writers, data
retention, or multi-process authorization. A separately reviewed restricted
role and startup composition are required before enabling the capability. Do
not perform uncoordinated restore: authority rows, monotonic revision sequence,
and grant records belong to the same consistent backup snapshot. Never reuse
an old revision; a recovery must preserve the monotonic revision floor of both
authority and retained grants, including any orphan records. The service
never deletes authority rows; external deletion or sequence rewinds are not
supported.

The exact catalog compatibility check pins the actual PostgreSQL 16 major and
identical canonical numeric server version in both reads, as used by the
disposable CI service; do not claim unsupported server versions. There are
31 synthetic query-boundary cases, and 20 mandatory individually named actual PostgreSQL cases
(including exact deparsed constraints and unchanged authority attestation,
malformed catalog, wrong partial predicate/collation, RLS, extra FK/trigger,
role grants and shadowed path). No actual database acceptance is claimed
until the hosted gate executes every named case with zero skips. No live
grant acceptance or provider-side revocation claim follows from a schema
probe.

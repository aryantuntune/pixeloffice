# Invitation addresses and user schema maintenance

PixelOffice keeps a profile per provider and opaque subject. Matching addresses
do not link profiles, share roles or choose the in-office audience. A trusted
address is used for outbound Calendar delivery. A user can always receive
an in-office invitation by ID without having a delivery address.

## What changes for members

- Only a fresh successful sign-in can set or retire an invitation address.
  Joining with a previous JWT, reconnecting greytHR, editing a profile and
  connecting a calendar cannot set it. A token restored after a memory-only
  restart has no invitation address until the next verified sign-in.
- Google sign-in requires verified email as before. For delivery, PixelOffice
  also requires Gmail or a current hosted domain. See
  [Google's guidance on authoritative addresses](https://developers.google.com/identity/sign-in/web/backend-auth).
  A Microsoft email or username hint and an ESS profile email do not establish
  current mailbox ownership. These sign-ins still work and retire any prior
  address for that specific identity. See Microsoft's
  [claim reference](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference).
- The scheduler fixes the intended IDs at scheduling time. Once Google
  credentials are ready, it reads the organizer and all selected contacts
  in one repository snapshot immediately before dispatch. A committed change
  before that snapshot counts. A later change cannot recall a request already
  sent for delivery. A failed read skips the external request and leaves the
  in-office meeting intact. It compares lowercased delivery addresses once per
  mailbox and excludes the organizer and mapped room. With no trusted
  organizer address, it omits external people. A configured room resource
  may still be reserved. The original local recipient list stays unchanged.
  Everyone with access to a shared mailbox may see external email. Delivery
  cannot prove eligibility for an in-office Join action.
- An identity update gets a private increasing number before the provider
  exchange. Of two callbacks for one ID, a later reservation that commits
  first supersedes the earlier one. An earlier completion cannot erase a
  newer clear or replace a newer value. Failed exchanges can leave gaps.
  Only the current revision is stored, with no history of sign-ins.
  Null revision means an unverified legacy profile.

## Deployment states

| State | Behavior |
|---|---|
| No database configured | In-memory identities and addresses last for the process lifetime. |
| Configured database unreachable or bootstrap failed | The normal temporary office fallback remains available. Company SSO must stay disabled. |
| `legacy` | Original unique email index. Existing sign-ins and profile updates work. External profile addresses stay unavailable. |
| `ready` | Independent subjects may share an address. An existing address becomes usable only after a fresh trusted provider exchange. |
| `restricted` | Both indexes exist. The current release writes profiles only and hides addresses until explicit reactivation. |
| Check failed | Do not enable company SSO. Check the database, search path, grants and definitions with the operator. Never rename or drop unexpected objects just to pass this check. |

The schema check is separate from general office health. The application checks
the actual pool's relation and privileges at startup. Restart every instance
after database changes. Do not change schemas, sequence state or search paths
under running instances. A provider failure or a conflicting write cannot
trigger an automatic account merge.

### Readiness after an upgrade or restore

The check recognizes the original eight profile columns and, after migration,
the optional revision column. It requires the original insert defaults
(`member` for role and `now()` for each timestamp). Extra columns, rewritten
inserts, user-defined triggers, additional checks or foreign keys on this
table require separate operator review. The check never modifies them.

Use an ascending bigint sequence starting at 1 with minimum 1, maximum
9223372036854775807, increment and cache 1, and no cycling. The readiness
check reads the sequence state and scans current revisions once at startup.
The next issued value must exceed every stored revision, including clears.
The check reads `is_called` to distinguish an unused value from an issued one.
It rejects exhausted or out-of-range counters and never consumes or resets
a number. After a partial restore, keep writers stopped until an operator
has verified a consistent backup of the profiles and counter, then run
`check` with the service role before restarting.

## Fresh installation

Use `server/db/init.sql` in an empty application schema. The default bootstrap
also runs when `AUTO_MIGRATE=true`. It creates users and both nonunique indexes
plus a bigint sequence owned by the nullable `invitation_revision` column.
The bootstrap skips an existing users table. With automatic migration off,
install the reviewed schema explicitly and check with the application role.
A separate service role needs schema usage, SELECT, INSERT and UPDATE on users
and both USAGE and SELECT on `users_invitation_revision_seq`.

## Upgrade an existing office

1. Rehearse on a disposable restored copy. Back up and verify restoration
   including sequence state. Audit integrations for email lookups, uniqueness
   assumptions and cross-account grants. Reserve disk for both indexes and
   write-ahead logs. Allow a maintenance window for a full index build under
   an exclusive table lock. If it will exceed the bounded window, stop and
   plan a separate reviewed migration.
2. Stop all writers and old bootstraps, including Docker initialization jobs.
   Keep older binaries stopped. An old bootstrap can silently recreate
   uniqueness before the first shared address. Older writers can replace a
   trusted address without updating its revision.
3. Provide `DATABASE_URL` through the process environment, including the
   intended database, role, TLS settings and search path. The command does
   not load a project environment file. Use the table owner for changes.
   The effective user schema must be the requested schema with no additional
   application namespaces in the path. Use trusted schemas with restricted
   CREATE permissions. Only simple lower-case schema identifiers are accepted.
   Substitute the actual database and schema for the example names.

   ```sh
   npm run users:schema -w server -- check pixeloffice public
   npm run users:schema -w server -- apply pixeloffice public
   npm run users:schema -w server -- check pixeloffice public
   ```

4. The first check is read-only. Apply validates the target and schema, takes
   the same advisory lock as bootstrap and an exclusive lock on the qualified
   table, and checks object identities again. It adds a nullable revision
   without backfilling user data, creates the owned sequence and replacement
   index, verifies them, and retires only the matching qualified legacy index
   with RESTRICT. Repeating apply on a verified ready schema makes no changes.
   Lock waits are limited to one second, statements to 30 seconds and idle
   transactions to 10 seconds. Errors roll back the transaction. After a lost
   connection or uncertain commit, run check again before deciding to retry.
5. Confirm `ready` using the actual application role, granting sequence USAGE and SELECT
   first if needed. Start the compatible release and verify independent test
   profiles, fresh sign-in, profile edits, reconnect and invited recipients.
   Never use real delivery destinations in a rehearsal.

For the locking and sequence details see PostgreSQL's
[locking reference](https://www.postgresql.org/docs/16/explicit-locking.html),
[index catalog](https://www.postgresql.org/docs/16/catalog-pg-index.html) and
[sequence documentation](https://www.postgresql.org/docs/16/sql-createsequence.html).

## Rollback

Disable the affected provider first and retain a compatible release. If an
operator specifically needs to restore uniqueness, stop all writers, take a
verified backup and run the following after checking the intended target.

```sh
npm run users:schema -w server -- restore-unique pixeloffice public
npm run users:schema -w server -- check pixeloffice public
```

This refuses collisions, including case and surrounding-space variants,
without printing addresses. Never delete, clear or combine profiles to make
rollback work. A successful restoration keeps the new column, sequence,
replacement index and every account. It results in `restricted` on an upgraded
schema. Leave old writers off. A later reviewed `apply` can resume delivery.

## Disposable integration tests

`TEST_IDENTITY_DATABASE_URL` must point at a separate, empty, disposable
database named `pixeloffice_identity_test_<suffix>`, using the connection
format described for `TEST_DATABASE_URL` in the README. Use a dedicated
test role with CREATE and TEMPORARY privileges. Run
`npm run test -w server -- maintain-users`. These tests commit inside fresh
random schemas, exercise simultaneous connections, deliberate interruption
and lock timeout, and leave the schemas for inspection. Discard that database
externally after the run. The regular `TEST_DATABASE_URL` contract remains
rollback-only. No application database URL is used by either fixture.

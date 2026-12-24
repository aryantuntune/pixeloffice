# Layout revisions and storage

This is the storage contract for versioned office layouts. It is independent of the HTTP routes, the editor and occupied-room handoff. Connecting the old editor's activation endpoint directly to this repository is unsafe. A realtime writer must coordinate every room before publishing.

## What a revision represents

A plan has one editable draft. Its counter starts at 1 and advances on every save or restore. A caller creating a plan supplies an expected draft revision of 0. A caller updating an existing plan supplies the revision it loaded. Unfinished drafts must fit the shared structural limits. They can still contain unresolved entrances and links.

Initialize the office before saving. The codec checks the compact JSON size in UTF-8 against the 4 MiB limit. A legacy editor cannot overwrite a draft containing explicit layout metadata. Use a version-aware editor or save under a new ID. Restoring a retained publication intentionally preserves that document's schema.

The office has a single active publication, initially revision 1. Its counter increases on every successful new publish across **all** plans. A live document always passes the shared playability checks. Changing a draft never changes the active document. Restoring a prior publication copies it to a new draft and requires the same explicit review and publication as any other edit.

The server retains the latest publication plus up to ten earlier documents **per plan**. It keeps a compact receipt for every successful publish, including those whose large documents have been retired. Receipts contain only an opaque operation ID, plan identifier and revision numbers. Reuse the same operation ID for an identical retry. Reusing an ID with different inputs is a conflict. Use randomly generated IDs and never encode a name, room occupant, address or timestamp in them. Receipts consume a small amount of additional storage per publication.

## Write and recovery contract

1. Load the current draft revision and active office revision.
2. Submit both with a fresh operation ID. A replay returns the original receipt before checking today's counters. A stale draft or active revision otherwise rejects the request.
3. A new publish validates the exact stored document. The caller must synchronously guard all rooms, check any live room dependencies, and return every current and reserved position from the prepare callback. The repository checks each point for a surviving floor, walkability, accessibility and portal conflicts. Only an empty office may return an empty list. Hold the guard through commit and live adoption. No asynchronous guard acquisition is allowed. This repository never contacts a room or changes an avatar.
4. Commit the document, active pointer, receipt and history rotation in one transaction. Only an applied result warrants a live handoff. Discard candidate geometry after a failed preflight.
5. If the outcome is uncertain, keep layout-dependent actions gated. Reconcile against the receipt and active pointer through a **new serialized transaction on the same authoritative store**. A degraded fallback cannot publish or reconcile. Only a result from the authoritative store can release this guard, including the original memory store for a zero-config office. A plain active read can still see the previous revision while the interrupted transaction finishes. If the operation committed, adopt it once. If it rolled back, retain the last known-good office and allow an explicit retry. If storage remains unreachable, do not assume either outcome.

A database transaction serializes storage changes only. It cannot coordinate occupants on separate realtime servers. Run a single realtime writer per deployment. Keep official publication disabled in a degraded session. Local draft editing and export can continue without inventing durable revisions.

Storage failures expose only a fixed category through `LayoutStorageError.reason`. Operators can distinguish connection checkout, disconnect, query, schema, timeout and release failures. The `invalid` category covers consistency or configuration errors. Keep the underlying database messages, addresses and query values out of logs.

## Database preparation

The optional PostgreSQL adapter checks out connections from the existing database pool. Schema creation uses [server/db/layouts.sql](../server/db/layouts.sql), independently of the users bootstrap. These four tables store geometry and revision information only. The local transaction has bounded lock and statement waits. Failed or timed-out connections are discarded.

When automatic migration is disabled, have an operator apply the layout file once to the same database and schema as the service with standard PostgreSQL tooling. Use the operator's normal connection profile, with credentials outside command lines. For example, in the repository root, after selecting the intended database.

```sh
psql -X --set=ON_ERROR_STOP=1 --single-transaction --file=server/db/layouts.sql
```

Run migrations before serving traffic. Seed only when the new tables are empty. If existing records have no valid active pointer, inspect and reconcile from an operator backup. Never overwrite them with the starter office. Removing the layout feature does not require dropping these tables. Existing in-memory offices have no automatic migration source. Export any work that must survive before changing servers.

## Disposable integration tests

Use a separate throwaway PostgreSQL database for these committed, multi-connection tests. Its name must begin with `pixeloffice_layout_test_` and contain only lowercase letters, digits and underscores. Supply its complete URL as `TEST_LAYOUT_DATABASE_URL` to the test process. The same [test connection requirements](../README.md#optional-postgresql-repository-tests) apply. Use a dedicated role able to connect and create private schemas, with no write access to unrelated tables.

Run `npm run test -w server -- layout-repository.contract layout-store.fixture`. With the variable absent the memory and timing tests run normally. Before opening a pool, the fixture verifies the exact reviewed LF or CRLF bytes of `server/db/layouts.sql` and holds that copy for setup and reopen. Any SQL change requires reviewing the migration and explicitly updating the fixture pins. The production adapter has a separate migration path. Each test verifies the actual database and current role before DDL, creates an independent random namespace, and records its OID and the four table OIDs in the setup transaction. Every repository checkout and reopened pool verifies those identities, path resolution, owners and ordinary permanent table kinds before use. A failure discards the connection. These tests write real committed data. They exercise a fresh pool on reopen, competing submissions, visibility during rollback, retention, and a lost response on both sides of commit. Discard the entire **disposable test database** after testing. The suite never guesses a name to drop or reuses the user test URL.

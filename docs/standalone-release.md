# Standalone digest-pinned release and recovery

This procedure applies to the **standalone Docker office** named
`pixeloffice-app`, exposing container port 2567 only at
`127.0.0.1:2567`. It does not control the separate, externally managed unified
Podman Compose stack or change its GitHub deployment workflow. Do not use it to
reconfigure that stack. A release is not proven successful merely because its
process starts or `/api/health` returns HTTP 200.

## Before stopping the office

- Plan a maintenance window. PixelOffice's live-layout registration assumes a
  single active writer. Never bring up a second instance against the same office
  database as part of a blue-green deployment. Keep the Node port private and
  use the trusted HTTPS reverse proxy from the [enterprise guide](enterprise-deployment.md).
- Obtain and verify the immutable registry digest of the exact tested release,
  including its platform. Use `djdiptayan/pixeloffice@sha256:<64 hex characters>`,
  not `latest`, a mutable version tag, or an unverified image.
- Prepare the private environment file: enterprise authentication, trusted
  reverse proxy, fresh office signing secret where needed, complete company
  admission, and the intended durable PostgreSQL configuration. Verify backups,
  permissions, layout state, and the user schema. **Explicitly establish that
  the target release can safely read/write that database and that any rollback
  is schema-compatible**, including whether migration must be done separately.
  See [layout storage](layout-storage.md) and [user schema](user-schema.md).
- The script requires a local authenticated Docker engine, bash, curl, timeout, cmp and
  flock. All standalone operators must share its host lock (default
  `/var/lock/pixeloffice/deploy.lock`); provision its parent directory owned
  by the single authorized deploy operator with mode 0700, without symlinks.
  Do not point the launcher at a remote daemon or use it concurrently with
  manual/Compose deployments. Set the optional lock path only when all
  operators share the same replacement path.

```bash
./scripts/deploy-pixeloffice.sh deploy "$VERIFIED_DIGEST_REF" /private/office.env --confirm-compatible /private/compatibility.receipt
```

The compatibility receipt is an operator-reviewed audit contract, not an automated
migration check. Provide exactly these five newline-delimited, non-secret fields:

```text
operation=deploy
target=djdiptayan/pixeloffice@sha256:<exact target digest>
source_image_id=sha256:<actual current local image ID, or none>
backup_ref=<verified backup identifier>
schema_review_ref=<review reference covering current data, user/layout schemas, and target compatibility>
```

Use the exact current image ID from a targeted container inspect, not a tag.
For rollback use `operation=rollback` and the retained target digest; source
image is the current candidate, or `none` if absent. The launcher validates
these fields and preserves the supplied record in the private operator state
directory. It does not inspect the backup or prove schema compatibility. The launcher pulls the exact reference; snapshots the
env file privately; runs a network-disabled, no-listener configuration
preflight in that image and requires its fixed admission-gate capability receipt; verifies the running predecessor on the expected
private port; closes the admission marker before changing containers and disables its automatic restart, stops it, confirms it stopped
and retains it as `pixeloffice-app.previous`. It then starts the exact
pinned candidate with restart disabled, checking its actual image ID and
private port plus up to twenty HTTP 200 readiness probes (two-second request
timeout, two seconds between attempts, with a 60-second polling budget and bounded
read-only Docker queries). It separately requires the closed-marker HTTP maintenance response before enabling admission. After the candidate's
network-disabled preflight by exact local image ID and real closed response,
the launcher atomically records the capability, bound to the exact container
ID, digest, image ID and admission-directory device/inode, in its private
operator-owned state. Only after verification and preserving that record does it enable
the candidate's automatic restart, atomically opens its operator-owned read-only
mounted admission marker. Before opening it, the launcher rechecks exact
running/image/port identity, readiness and the closed admission response after
the restart-policy update. After opening it, the launcher requires an actual
HTTP 200 authenticated-office configuration response, readiness, and exact
running container identity again. Any mismatch closes the marker and stops
the exact candidate; a successful result describes the final checks, not a
guarantee against later process failure. The server denies ordinary HTTP,
matchmaking and new websocket connections while the gate is closed or internal
readiness is false; only health/readiness probes remain available. A stale
existing proxy route therefore cannot admit staff to the warming candidate.
The gate is rechecked during room joins, and also fails closed after restart
when storage/admission readiness is lost. Existing connected clients are
drained by the normal shutdown path.

When an enterprise server has mounted the static client, a denied browser
navigation to a known office document can receive a self-contained HTML
maintenance page with an explicit **Try again** link. It still returns HTTP 503
(`Retry-After: 5`, `no-store`) and waits for the visitor to retry manually.
Only exact document GETs with explicit acceptable HTML are eligible. API-only
servers, API requests, matchmaking, upgrades, other paths and non-document
clients retain their original blocked responses. The page never opens the
operator's marker or discloses deployment status details. Keep routing staff
traffic based on readiness and the verified admission response.

The preflight does not make provider/database calls. It checks enterprise
admission configuration and the same strict PostgreSQL/TLS configuration
used by the real client; actual storage readiness is evaluated after the
candidate starts. If `SERVE_CLIENT` is enabled, preflight also requires the
actual client entry to be a readable nonempty regular file before issuing the
capability receipt and before stopping the predecessor. The actual server
rechecks local entry availability at startup and mount before binding.
Explicit API-only deployments remain valid; this does not certify all assets
or browser behavior. A private CA must be available at its configured path inside
the exact tested image for both preflight and application startup. The standalone
launcher currently mounts only its protected admission-marker directory; it
does not copy a host CA file into the candidate. Do not claim that it verifies schema
compatibility, credentials, external provider availability, HTTPS, network
policy or data recovery. The precursor should already be healthy: if it is
not, the script refuses a normal rollout rather than destroying troubleshooting
state.

## Recovery and retained containers

A candidate that fails or is interrupted is stopped by its own created ID
when possible; it is not automatically deleted. There is **no automatic
rollback** (a migration can make the old release unsafe). The previous
container and image remain stopped and retained. If the script or host is
interrupted forcibly, the Docker daemon is unavailable, or candidate cleanup
fails, inspect the exact running/stopped containers before any recovery; do not
launch another writer based on a partial output line. An unready server is not
a staff-traffic destination. Keep recovery access private and do not clear a
database registration to make a rollout pass.

When a prior digest-pinned enterprise office is verified compatible with the
current data, run:

```bash
./scripts/deploy-pixeloffice.sh rollback --confirm-compatible /private/rollback.receipt
```

Rollback validates the exact retained image, enterprise profile, same read-only
admission gate mount, current compatibility receipt, and an independent
exact prior successful gate-capability record in the same private operator
directory. A matching environment variable and mount alone are not proof
that an older executable enforces them. A missing, moved, malformed, mismatched
or non-private record refuses rollback before closing admission or starting
the predecessor. Retain these non-secret records with the retained containers.
This is operator-owned provenance from the trusted launcher, not a signed
attestation against a privileged host operator; do not change the retained
container's executable or replace the state directory.
The launcher then stops the existing candidate if present, retaining it as
`pixeloffice-app.failed`; restores the predecessor and checks the readiness
of the exact restored image before enabling its restart policy, followed by
the same pre-open and post-open checks. If rollback
fails, it also exits nonzero and tries to stop that exact restored container.
The procedure refuses automatic startup of an older mutable-tag, demo/legacy
or ungated or unproven predecessor; coordinate manual compatible recovery for the first migration of
such a deployment. The predecessor's previous environment and image are kept
in its original container; restart is disabled while retained.

After validating an office's enrollment, current backup and recovery plan, the
operator may explicitly archive a stopped previous/failed container under a new
unique name before another release. The launcher neither removes these
containers nor prunes images, and will refuse to overwrite retained recovery
state. Review the old container's secret retention policy before deciding on
later operator-managed cleanup. The gate remains closed after a failed/uncertain switch. Verify operator state
and exact ownership before reopening admission; never manually publish its
marker to make an unready office pass. The temporary private env snapshot is removed
on ordinary process exit; after a forced termination inspect private temporary
deployment material using normal privileged host hygiene.

The external Podman Compose workflow and its reverse proxy require a separate
verified migration from mutable tags to pinned digest and readiness-gated
routing. Do not treat an unchanged external workflow as enterprise deployment
certification.

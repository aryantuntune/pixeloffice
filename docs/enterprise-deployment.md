# Enterprise deployment preflight

PixelOffice's local, zero-configuration office is a **demo**, not a company security
configuration. An existing unprofiled office retains its previous authentication
behavior for compatibility. To opt into the stricter organization profile set
`OFFICE_DEPLOYMENT_PROFILE=enterprise` in the server environment. To explicitly
select the local demo set `OFFICE_DEPLOYMENT_PROFILE=demo`. A typo is an error,
not a fallback to guest entry.

## Prepare the environment

1. Keep the Node listener private. In a container/VM use a loopback-only host
   mapping for port 2567 behind a trusted HTTPS proxy. The proxy must overwrite
   forwarded headers, preserve the Host and set `X-Forwarded-Proto: https`.
   Set `TRUST_PROXY=true` only in this topology. The server cannot verify the
   firewall, proxy, certificate or DNS from the profile flag.
2. Set `AUTH_REQUIRED=true` and configure **company OIDC** with a trusted issuer,
   application registration, a signed assignment claim or exact subject
   allowlist, and the matching public HTTPS origin. No provider requests are
   made by health checks. Follow the [company sign-in configuration guide](company-sign-in.md). Do not copy sample credentials or point
   test registrations at your organization.
3. Generate a fresh signing secret with `openssl rand -hex 32` and inject it
   privately as `JWT_SECRET` (64 hexadecimal characters). This is a format and
   elementary placeholder check, not a measured entropy test. Never share a key
   between different offices. For an existing office changing admission policy,
   first plan the cutover: drain old room connections, rotate the secret and
   restart the office together so tokens from the earlier policy are not accepted.
4. Leave `OIDC_ALSO_ALLOW` unset and disable greytHR login in enterprise mode. This first certified configuration supports the
   assignment/subject-bound company sign-in method only. Legacy Google,
   Microsoft and greytHR offices remain compatible **outside** this profile,
   with their existing limitations. Adding them as enterprise alternatives
   requires independently verified organization membership at those entry
   points. A verified email address or a configured HR company label alone
   does not prove employer membership.
   Leave the legacy `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` unset or
   genuinely empty. Even if the company policy hides the Google login
   provider, those credentials independently activate the legacy Calendar
   consent and polling path, which is not certified for enterprise. Any
   nonempty/partial or whitespace-only legacy credential fails preflight
   before connecting to the database or starting Calendar. The distinct
   `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and `OIDC_ISSUER` settings remain
   appropriate for company sign-in, including a trusted Google OIDC issuer
   that satisfies the required admission policy. Enterprise Calendar will
   need separately verified owner consent, grants and adapter fencing; there
   is no legacy fallback.
5. Supply a complete durable PostgreSQL `DATABASE_URL`, with an explicit
   username, password, hostname and database (port defaults to 5432). Encode
   reserved characters in the user/password/database components. The enterprise
   client defaults to TLS 1.2+ with certificate-chain and exact hostname/IP
   verification using Node's trust store. For a private CA, provide a readable
   PEM certificate bundle at `DATABASE_SSL_CA_FILE`; mount only the intended
   trusted CA certificates, not a private key or server leaf. `DATABASE_SSL=require`
   or `verify-full` and the URL's matching `sslmode=require` or `verify-full`
   mean full host verification here. Contradictory, duplicate, weakening,
   or extra connection-string parameters (including sslrootcert, host, options,
   ssl, or libpq compatibility) fail preflight instead of overriding TLS in pg.
   Remove ambient PostgreSQL driver credential, endpoint, TLS and session
   variables; a matching `PGSSLMODE` is permitted but not needed. Do not disable
   global Node TLS verification or force the optional native pg driver; the
   locked JavaScript driver is the verified TLS implementation. An explicit `DATABASE_SSL=disable` (or matching
   URL `sslmode=disable`) is allowed only for literal 127/8 or ::1 addresses
   without a custom CA, intended for a controlled local test/service sidecar;
   localhost names, other private addresses and remote hosts must verify TLS.
   In a container the CA path must actually exist inside the container and be
   readable during both configuration preflight and application startup; an
   environment variable alone does not mount the certificate file.
   Keep durable, independently backed-up identity and layout storage and run
   documented schema checks before admitting staff. The profile does not
   provision a database, verify backups, certify disaster recovery, or turn
   this application into a multi-organization service.

## Startup and traffic gate

The enterprise profile refuses to listen when authentication is not required,
the signing secret is absent or malformed, the trusted-proxy setting is missing,
an unverified legacy sign-in path is exposed, or PostgreSQL configuration
is absent, malformed or cannot enforce required TLS. Operator logs identify the
configuration problem without printing the secret, provider details or account
information.

For already-authenticated offices, including legacy offices, a locally
unavailable required sign-in method prevents readiness even when the layout
store is available. A configured company method uses its own effective status
(registration and active user repository capability), rather than a raw
environment toggle. An enabled legacy method remains available to legacy offices
when an independent optional company method is unavailable. No failure
enables guest entry. If the feature is not configured, zero-config
local demo mode remains ready.

* `GET /api/health` is open, uncached process liveness. A running but unready
  server still answers 200 with `{"ok":true,"ready":false}`.
* `GET /api/ready` is open, uncached readiness. It combines the existing layout
  storage gate, effective admission gate and (in enterprise) a fresh successful
  round trip through the configured PostgreSQL pool. It answers 503 until all
  applicable checks pass, or 200 with `{"ready":true}` when they do. The public
  response reveals neither credentials nor provider details. After successful
  bounded initialization, the new connectivity observation starts unverified;
  a non-overlapping probe runs five seconds after the previous settles, and a
  successful result expires at ten seconds from dispatch (not completion).
  Failure, a stale/stalled probe or drain withdraws readiness, without another
  SQL query per HTTP readiness check. A configured open admission marker still
  requires readiness; the probe never opens a marker or disconnects existing
  sessions. Markerless deployments must enforce the external readiness route.
* An invalid enterprise security preflight exits nonzero before the HTTP/WS
  listener starts. Enterprise connection, migration, user-schema or layout
  initialization failure also refuses startup rather than serving temporary
  memory data. Enterprise pool checkout/connection is bounded to five seconds,
  the health query to five seconds, normal query-response waits to 20 seconds,
  server statements to 15 seconds and locks to five seconds (layout/authority
  transactions retain their stricter local limits). A timed-out or disconnected
  migration connection is discarded, never blindly reused or retried; inspect
  the actual schema and process registrations before recovery. These are
  individual operation bounds, not a promise of a fixed complete boot time. A missing entry method in an otherwise locked office with
  valid durable storage can start for troubleshooting, but readiness stays 503.
* If `SERVE_CLIENT` is enabled (`true`, `1` or `yes`, ignoring surrounding
  whitespace and case), the requested `client/dist/index.html` must be a
  readable nonempty regular file. Enterprise release preflight checks the
  actual local entry; the server checks it before durable initialization and
  again at the actual static mount before binding. A late failure exits
  nonzero through the bounded shutdown path below, with listener admission
  permanently cancelled for that process. Only a confirmed own registration
  can be retired after positive transport and HTTP drain. Explicit API-only
  deployment does not require the client build; demo and unprofiled startup
  retain their existing fallback. This is a startup entry-file check, not
  verification of all hashed assets, browser functionality, or monitoring
  future changes to the immutable deployment artifact.
* A listener bind failure (for example, an occupied port) exits nonzero. The
  server attempts bounded shutdown and retires only its own confirmed layout
  registration after the bind outcome and HTTP/realtime drain are confirmed.
  If the bind outcome or drain is unconfirmed, it does not attempt to remove
  the record. If release was dispatched but its confirmation was lost, the
  record's actual state is unknown; verify it before recovery. Never retry an
  uncertain release or remove another registration merely because a listen failed.
* The container health check already calls `/api/ready`. Configure a traffic
  router or launch procedure to enforce readiness; do not use liveness as a
  traffic gate.

Check the public HTTPS endpoint and the private local probe. Verify two
assigned administrators can sign in afresh, a normal assigned member cannot
administer, an unassigned account is refused, and a guest cannot join. Check
that your reverse proxy does not expose the Node port. Readiness does not
prove continuous PostgreSQL availability, ongoing schema/write privileges,
external provider availability, TLS termination, correct IdP assignments, or
end-to-end account enrollment. Those remain
operator acceptance checks and must use a disposable test office first.

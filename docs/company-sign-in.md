# Company sign-in

An office can keep greytHR, use Google or Microsoft directly, or register one OpenID Connect provider. A provider with hosted email sign-in can offer a password, a code, a passkey or MFA on its own site. PixelOffice receives a signed identity. It does not collect those credentials or provide password reset.

## Choose the entry policy

Use one organization and a unique, randomly generated `JWT_SECRET` per deployment. Keep configuration server-side. Set `AUTH_REQUIRED=true` before admitting staff. The default without configuration is still the development office with guest entry and open administration.

| Policy | Operator setup |
| --- | --- |
| greytHR | Enable `GREYTHR_LOGIN_ENABLED=true`, set `GREYTHR_SUBDOMAIN` to the office’s fixed tenant label, and configure the existing ESS proxy. HR sign-in is exclusive, even with OAuth credentials present. Keep company sign-in off. |
| Google only | Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `OAUTH_REDIRECT_BASE`. Register `/api/auth/google/callback` on that origin, restrict the application at the provider and clear other login credentials. |
| Microsoft only | Set `MS_CLIENT_ID`, `MS_CLIENT_SECRET`, `MS_TENANT` and `OAUTH_REDIRECT_BASE`. Use a specific tenant and app GUID. Register `/api/auth/microsoft/callback` and require assignment. |
| Company SSO or email | Use the settings below. Both force authenticated access. Only explicitly listed additional sign-in methods may be used. |

**Upgrading an HR office:** Set the tenant for the existing employee namespace before deploying, including offices that previously relied on their proxy’s default. Missing or invalid labels disable new HR sign-in and reconnect rather than allowing the browser to choose a tenant. Configure and verify your trusted ESS proxy to authenticate only against that tenant; PixelOffice does not treat a company display name or employee mailbox as evidence of employer membership. Existing employee IDs are unchanged. Do not switch tenants against the same identity database: a different employer can reuse employee numbers. Provision a separate office/database and session secret, and verify its administrator grants.

### HR connection lifetime

After upgrading, existing office sessions without the new private login identifier must sign in again to use attendance. Separate office logins (including two devices sharing an employee ID) retain separate HR connections; copied JWTs represent one login. Logout retires only that login’s local HR connection and outstanding reconnects until token expiry. PixelOffice does not send provider logout requests because the ESS proxy has not promised exclusive revocation handles: an opaque handle can be reused by another current or pending login. The provider’s own expiry remains authoritative. A completed upstream action may still take effect after a browser closes, and reconnect never repeats it.

The in-memory store admits at most 4,096 login owners and 64 concurrent login/reconnect calls and retains retirement markers through the office token deadline, with one shared periodic expiry sweep. A disconnected or retired owner receives no cached attendance times or provider-confirmed status from another device. It never evicts live or retired unexpired owners to make space. The attendance service serializes explicit actions per employee, rejects overlapping actions and discards older status replies. An unconfirmed dispatched action needs a fresh successful provider status before any subsequent action; polling and reconnect never replay it. In-flight/uncertain attendance coordination is bounded, and unknown or full capacity fails closed. A process restart clears those markers and provider connections. A still-valid token can explicitly reconnect by re-entering credentials after restart; this is not durable token revocation across restarts or multiple processes. If durable or global sign-out is required, use coordinated secret rotation and drain rooms until shared revocation is available. Existing office JWTs retain ordinary office access until expiry. Deployment tenancy and the trusted ESS proxy’s independent account admission are prerequisites.

## Register a company provider

1. Use a confidential web application in a restricted organization or realm. Register only the exact HTTPS callback, e.g. `https://office.example.org/api/auth/company/callback`. Enable code flow, S256 PKCE, `form_post`, RS256 ID tokens, client secret basic authentication and the `openid email profile` scopes. Check the provider advertises these capabilities in its OpenID configuration. See [OpenID Connect discovery](https://openid.net/specs/openid-connect-discovery-1_0.html) and [form POST response mode](https://openid.net/specs/oauth-v2-form-post-response-mode-1_0.html).
2. Obtain the application's exact, stable `sub` values from the provider's administrator or claims preview, including the first operators. A directory's internal ID can differ from the app subject. Use opaque subjects, since account IDs include a reversible representation of the issuer and subject and are used as office user IDs. Never put names, addresses or secrets in the issuer path or subject.
3. Choose **one** admission policy. For a small office, set `OIDC_ALLOWED_SUBJECTS` to a JSON array of 1–2,048 exact case-sensitive subjects. For a group, configure the provider to emit a private, administrator-controlled `pixeloffice_access` string in the **signed ID token** only for assigned users and set `OIDC_REQUIRED_ASSIGNMENT` to that exact value. Use an app-specific value. Do not map a profile field that employees can edit. A mailbox never grants access. `ALLOWED_EMAIL_DOMAINS` optionally adds a verified-domain restriction.
4. Configure a single public HTTPS origin for the app, API and WebSocket. Preserve the original Host. With TLS termination, set `TRUST_PROXY=true` only when the proxy overwrites forwarded headers, sends `X-Forwarded-Proto: https` and the backend is reachable only through that trusted path. For local testing build the client, enable `SERVE_CLIENT=true` and put the combined server behind a trusted local TLS proxy. The split-port Vite setup remains available for the default development office.
5. Check [user schema readiness](user-schema.md) for existing PostgreSQL installations. Company sign-in is unavailable if the active repository cannot keep separate IDs sharing a mailbox. Deploy with the same role and provider configuration for the whole office.

Example for a provider configured by its administrator to handle email sign-in, with the secret supplied separately through the server environment.

```dotenv
AUTH_REQUIRED=true
OAUTH_REDIRECT_BASE=https://office.example.org
OIDC_ENABLED=true
OIDC_ISSUER=https://identity.example.org/realms/staff
OIDC_CLIENT_ID=pixeloffice
OIDC_LABEL=email
OIDC_REQUIRED_ASSIGNMENT=office-staff
```

- Set `OIDC_CLIENT_SECRET` in the secret manager. Use `OIDC_LABEL=company` for **Continue with company SSO**. This label only changes the button. Configure the actual authentication factors at the identity provider.
- If `CLIENT_APP_URL` is set, use the same origin and `/app`. Keep the issuer exactly as registered, including trailing slash, with no query, fragment or URL credentials. Discovery, authorization, keys and token endpoints must be HTTPS. The issuer pins the default origin. Set `OIDC_AUTHORIZATION_ENDPOINT`, `OIDC_TOKEN_ENDPOINT` and `OIDC_JWKS_URI` to pin paths or permit specific different origins. Each must exactly match the corresponding metadata value. HTTP redirects are rejected. Discovery is lazy, cached for five minutes and retried on the next explicit action after failure.
- `OIDC_ALSO_ALLOW=google,microsoft` optionally enables either or both configured alternatives. Each must independently enforce the office's admission policy. Google credentials for Calendar alone do not allow Google login in company mode. Calendar consent, meeting participation and attendance remain separate actions.
- With company settings present, missing or invalid registration keeps guest entry and open administration disabled. Explicit `OIDC_ENABLED=false` disables the integration and restores the ordinary login policy. Leave `AUTH_REQUIRED=true` and verify a working alternative first.

## Verify and operate

A person clicks the company button. Allow the new window and return to the initiating tab. A secure HttpOnly browser cookie accompanies the provider's form POST. A separate, in-memory tab proof is needed to exchange the one-use receipt. An interrupted flow must be restarted by the person. Use **Cancel sign-in** before closing an abandoned window. The browser may leave the provider window open. Canceling before the server accepts a verified finish prevents the office profile or invitation address from being written. Once that finish starts, the storage write cannot be withdrawn: even if the tab closes or the exchange expires, the profile or a changed/cleared invitation address may persist. A cancellation received during that write returns 409 (finalizing), rather than confirming a rollback, and prevents this exchange from issuing a session. It cannot undo a session already issued or an action already processed by the provider.

A process holds at most 512 pending attempts, with a three-minute maximum and a 30-second completion window. A browser with four pending cookies must complete or cancel an attempt or wait for expiry. Restarting the server invalidates pending sign-ins. Use a single process or consistent routing of the whole flow to one process until there is shared atomic transaction storage. Keep request bodies, tokens, cookies and sign-in URLs out of logs, including at the proxy.

Sign in as an assigned member and verify the office opens. Under **Edit profile → Account ID**, copy the exact `oidc:` ID, independently check the operator's account and set `OFFICE_OWNER_IDS` or `OFFICE_ADMIN_IDS` as described in the [role guide](../README.md#assign-office-administrators). No first-user elevation or email grants apply to this method. Distinct issuers or subjects get distinct profiles even if their mailboxes match. A successful later login with no verified address removes the former invitation address unless a domain restriction rejects that login.

Confirm a fresh owner can manage the office, a member cannot, an unassigned account is refused and the previous HR attendance behavior remains available only in HR mode. Check `/api/auth/config` for the selected options. When the provider cannot be reached, retry after recovery or choose another approved method.

**Changes and rollback.** Removing an assignment, switching providers or disabling an entry point prevents future sign-in under that policy after rollout. Existing JWTs remain usable until expiry (`JWT_EXPIRES_IN` defaults to 12 hours), and connected rooms are retired at their signed office session deadline. Provider-side grants and already-admitted external work have separate lifetimes. For immediate cutover, drain active rooms, rotate the office secret on every instance and restart together. This signs everyone out and invalidates pending grants. Verify an alternate administrator login before a change. To roll back, restore the previous restricted settings and restart. Keep the compatible identity schema. Changing issuer or subject creates a separate identity and requires fresh grants.

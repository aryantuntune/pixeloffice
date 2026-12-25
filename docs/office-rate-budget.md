# Office API rate budget

An office frequently places hundreds of employees behind one public IP. The
server categorizes requests by their **effective trusted source**, a stable
**verified JWT subject** for ordinary member requests, and a bounded route
lane. A claimed subject, unsigned or expired token, cookie, email, session
ID or untrusted forwarded header is not an identity proof. Existing route
authorization remains independent and unchanged.

Default budgets use the configurable base of 60 tokens per 60,000 ms;
the continuous token bucket permits an initial burst and refills steadily.

| Lane | Per key(s), default burst | Lane-wide aggregate burst |
|---|---:|---:|
| Member | 60 per verified subject and 6,000 per effective source | 12,000 |
| Anonymous | 60 per effective source | 1,800 |
| HR credential login/reconnect | 60 per effective source | 1,200 |
| Public sign-in config | 600 per effective source | 3,000 |
| New OAuth/company sign-in | 240 per effective source | 2,400 |
| Existing provider callback/finish/cancel | 480 per effective source | 4,800 |
| Presented JWT signature-verification attempts | 12,000 per effective source | 24,000 |

The last row separately budgets signature work before expensive verification;
even requests rejected after signature verification used that resource. It is
bounded abuse protection, not an absolute valid-user admission guarantee: an
exhausted verification source or aggregate allowance can delay legitimate JWT
requests before their identity is known.
Application lane debits are atomic: no request denied by the subject,
source, state limit or lane aggregate spends any other application token.
The auth route classifier includes GET/HEAD equivalence and Express's decoded legacy provider parameter; invalid or unknown auth paths use only the strict anonymous budget. Actual
mounted paths are relative to /api; duplicated prefixes cannot receive reserved
enrollment budgets or health exemptions. The original path is additionally checked
for repeated separators, because nested Express mounts can consume them and
dispatch an otherwise differently budgeted handler. Such requests use only the
strict anonymous budget and are refused before any handler (400, or 429 when
exhausted); query parameter values are not part of that check. Separate lanes reserve capacity for existing handoffs and member requests
when new unverified traffic hits its own aggregate. The credential lane
does not raise the old per-source password-attempt burst. All limits are
process-local, **not measured deployment throughput** or distributed quotas.
Tune the configured base only after a representative synthetic pilot.

The existing targeted companion-exchange limiter keeps its own stricter
per-source allowance and independent aggregate. Both health and readiness
GET/HEAD probes remain exempt, including the actual Express router’s
case-insensitive literal paths and one optional trailing slash. Encoded static
segments, duplicated prefixes, and extra slashes are not exempt. A limit denial before dispatch returns HTTP 429,
`Retry-After`, and fixed `code: "rate_limited_before_dispatch"`. The request
did not reach its handler. Other 429s and transport errors do not prove
a write is unconsumed; this patch deliberately does not introduce new client
retries. Existing company receipt ownership, deadline and single-use checks
remain mandatory.

## Operator notes

- Set `TRUST_PROXY=true` only behind a vetted reverse proxy that overwrites
  forwarding headers; otherwise the real socket peer is used. Invalid
  effective source strings share one fallback bucket; equivalent IPv6 and
  IPv4-mapped representations are canonicalized.
- The base capacity accepts integers 1–10,000 and the window 1,000–3,600,000 ms.
  Invalid values fall back to safe defaults rather than becoming unlimited or
  permanently unavailable.
- Each independent source/subject key table is bounded to 4,096 entries.
  Keys use a fresh process-local HMAC, store no raw IP, token, account ID,
  email or activity. A full table refuses new keys until fully refilled
  entries are swept; it never evicts a depleted key to admit another address.
  Idle full entries are removed on a 30-second sweep. Capacity exhaustion
  at extreme cardinality or abusive shared egress can still throttle legitimate
  callers; review aggregate limits and concurrency before onboarding a larger
  office. No guarantee against volumetric network attacks.

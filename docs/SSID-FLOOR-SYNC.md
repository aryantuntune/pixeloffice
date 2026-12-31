# Opt-in floor sync

The office works without floor detection. Each login starts with **Settings → Sync my floor** off. Enabling it allows an Office or Remote badge and a move to a detected floor. A colleague on the same virtual floor can see the badge. The helper is optional and requires a second, explicit pairing action.

## Upgrade together

1. Stop the old helpers. Upgrade the server, browser build and helper together. Close old tabs and reload the app before testing.
2. Configure the network rules for this specific office. There is no bundled SSID mapping. The [network planning notes](FLOOR-DETECTION-NOTES.md) include the previous site's rules for operators who need them.
3. The new browser ignores the previous browser-wide preference. Opt in again in each tab. Automatic transport recovery during the same login repeats a single browser check. Reloading, relogging or switching accounts starts over. Always pair again after disconnection, restarting the helper or changing servers.
4. Older clients still support normal office use and manual navigation. They cannot submit the new browser ticket. Older helpers cannot pair. Reports that only contain a code, an SSID, a shared secret or a matching IP have no authority.

To disable the integration, turn off sync, stop helpers, remove the optional mappings and restart the office server. Keep manual navigation available. Never reinstate address-based targeting as a recovery step.

## Configure a building

Use IDs from the active building. The defaults here are illustrative.

```dotenv
OFFICE_SUBNETS=10.1.0.0/16=floor-1,10.2.0.0/16=floor-2,10.0.0.0/16=ground
OFFICE_CIDRS=203.0.113.0/24
SSID_FLOOR_MAP=studio=ground,annex=floor-1
```

- `OFFICE_SUBNETS` checks IPv4 ranges in order. Put narrow rules first. `OFFICE_CIDRS` covers additional office networks with no known floor. Matching only such a range sets Office and leaves the avatar in place.
- `SSID_FLOOR_MAP` checks case-insensitive substrings in order, with the first match winning. Choose distinctive terms. A Wi-Fi name is a hint supplied by the helper. Never use it as evidence of attendance or for authorization.
- `FLOOR_SYNC_SECRET` optionally adds a deployment credential to the two helper endpoints. Supply the same value through secure configuration on both sides. A browser receives no shared secret. Pairing is still mandatory.
- Missing configuration, an unreadable address, a failed Wi-Fi read, and a mapping to an absent floor mean unavailable. A confirmed reading with enabled rules and no match means Remote. Unknown readings leave the last confirmed badge and the avatar alone.
- A first or changed physical floor can move an opted-in person to a reachable free landing. When that floor is full or temporarily unavailable, Settings shows the successful detection and explains why the avatar stayed put. Select **Retry moving to detected floor** to try once using the current reading. This works with either a browser check or a paired helper. A second block requires a fresh choice.
- A deliberate walk, elevator trip, seat change, layout publication, helper replacement or expiry, lost reading or opt-out retires the choice. An unchanged helper report never retries a landing. A browser can still use **Check network again** for a fresh reading. A confirmed Remote reading clears the detected floor without moving anyone. A later return to the same office can then move the avatar again.

## Transport and privacy

Use HTTPS and WSS for the office. HTTP is supported only in direct loopback development. With `TRUST_PROXY=true`, the location endpoints require the secure protocol from the trusted proxy or TLS on the socket. Only enable it on a backend reachable exclusively through a vetted proxy which overwrites forwarded protocol, host and address headers. With no forwarded address the proxied browser check remains unavailable. An operator using an internal CA must install trust in the browser and supply a trusted CA file to the helper as needed.

The server consumes the peer address transiently during a requested browser check and the Wi-Fi name during a paired report. The room holds no list of network addresses. The active tag, last confirmed physical floor, short-lived credentials and sequence number live only in process memory. No history is kept. Disable request/response body logging and redact authorization headers in proxies, traces and monitoring. Review access-log retention outside the app. Never paste codes, tokens, network names or actual addresses into support tickets.

Each credential is bound to its issuing process, room, socket, user and consent. Route the HTTP exchanges to the process holding that socket. If a deployment cannot do so, keep this optional feature off. A shared IP cannot identify a tab. Rotating an internal CA or a deployment secret requires updating helper configuration.

## Protocol and failure recovery

The server privately acknowledges `SET_LOCATION_SYNC` via `FLOOR_SYNC_CODE`. New clients include a monotonically increasing consent ID within the page. The wire-compatible `code` field is empty except when the person requests a pairing code. Eligibility and progress flags are private. The only location update broadcast to the current floor is the coarse badge or its explicit removal.

| Request | Authentication and effect |
| --- | --- |
| `POST /api/location/network` | Send a single-use 30-second ticket in the JSON body as `ticket`. A signed-in socket requires the matching login bearer even if the office accepts anonymous developer sessions. Only a successful claim by the same subject can trigger classification. The private socket confirms detection. |
| `POST /api/location/pair` | Explicit **Show pairing code** or **Refresh code** creates a one-use 10-character code for two minutes. Send `code` and the optional `secret` in JSON. The exchange returns an opaque 24-hour helper token. It supersedes any outstanding network request. A fresh code immediately invalidates the previous code and helper. |
| `POST /api/location/floor-report` | Use the helper token as a bearer. Send a positive integer `sequence`, optional deployment `secret`, and either an `ssid` or `unavailable: true`. Older or repeated sequences in this pairing are acknowledged without side effects. A new pairing starts a new sequence. |

No credential belongs in a URL. Network tickets are single-use even when classification fails. Choose **Check network again** for a fresh ticket. A helper must stop on 401 or 403. Check transport and operator settings, then request a new code. A 409 means the browser needs a fresh check. A 429 means pause before retrying. Pairing allows ten exchanges per minute per address bucket in addition to the API-wide limit. On shared gateways size the deployment for expected traffic and stagger setup.

Stopping the helper stops new reads. **Turn sync off in Settings** to revoke credentials immediately and clear the badge. This works even if ordinary socket actions are throttled. A late HTTP completion, report from a disconnected tab or earlier helper cannot change the current session.

## Verify with synthetic inputs

Use a disposable local office with the example Wi-Fi rules. Join in two private windows and enable sync in just one. Pair the [helper](../companion/README.md) with `FLOOR_SYNC_FAKE_SSID=annex`. Confirm that only the selected avatar moves. Take an elevator and wait through two polls. The avatar should stay put. Turn off sync and confirm the badge disappears and the helper stops at its next poll. With no mappings, verify normal walking, meetings and elevators still work.

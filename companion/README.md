# PixelOffice floor-sync companion

> **For isolated testing only during the pairing upgrade.** The legacy server can
> match several opted-in sessions at one network address. Some versions of
> Settings do not display the code. Keep sync off on shared networks until the
> session-only server and updated browser and helper are installed together.

A tiny, zero-dependency helper that reads your computer's current **WiFi network
name (SSID)** and tells your PixelOffice server which physical floor you're on,
so your in-office avatar lands on the right floor automatically.

It exists because browsers can't read the WiFi SSID, and an office is often one
flat subnet (so the server can't tell floors apart by IP alone). This helper
runs alongside your browser and bridges that gap.

## Privacy

This is deliberately small and boring:

- It reads **only** the WiFi network name (SSID) from your OS — nothing else. No
  keystrokes, no mouse, no screenshots, no productivity tracking.
- The SSID is sent to **your** PixelOffice server, mapped to a floor id, and
  immediately **discarded**. Application diagnostics omit network names and
  addresses. The legacy room still holds the socket address in memory for
  matching until disconnect.
- It does **nothing** unless you turn on **"Sync my floor to where I'm sitting"**
  in PixelOffice Settings. That opt-in is what lets a report move your avatar.
  Turn it off any time and reports are ignored.

## Requirements

- Node.js 18+ (uses only built-in modules — no `npm install` needed).
- Either run it on the **same machine** as your PixelOffice browser tab (the
  server then matches the report to your session by LAN IP), **or** pass a
  **pairing code** (`FLOOR_SYNC_PAIR_CODE`, below) so it matches by session
  regardless of IP. The pairing code is what makes this work behind shared
  office WiFi / NAT, a VPN, Docker, or with several browser tabs.

## Run it

Linux / macOS:

```sh
FLOOR_SYNC_SERVER=http://<office-server>:2567 node companion/floor-sync.mjs
```

Windows (PowerShell):

```powershell
$env:FLOOR_SYNC_SERVER="http://<office-server>:2567"; node companion/floor-sync.mjs
```

There's also a convenience wrapper for Linux/macOS:

```sh
FLOOR_SYNC_SERVER=http://<office-server>:2567 companion/floor-sync.sh
```

Then open PixelOffice in your browser, go to Settings, and enable
**"Sync my floor to where I'm sitting"**. That's it — when you move floors (and
connect to that floor's WiFi), your avatar follows.

## Pairing code (recommended)

By default the server matches a report to your browser session by **LAN IP**.
That breaks when several people share one egress IP (office WiFi / NAT, a VPN),
in Docker, or when you have multiple browser tabs on `localhost` in dev — you
can show **Remote** even with the toggle on.

To fix that, use a **pairing code**:

1. In PixelOffice **Settings**, enable **"Sync my floor"**. A short code (e.g.
   `FA9UES`) appears under **WiFi auto-detect**, along with the exact command.
2. Run the companion with that code:

   ```sh
   FLOOR_SYNC_SERVER=http://<office-server>:2567 \
   FLOOR_SYNC_PAIR_CODE=FA9UES \
   node companion/floor-sync.mjs
   ```

Now reports are tied to **your** session regardless of IP. The code is minted
per session, expires, and is invalidated when you turn sync off or disconnect.
It is never stored on disk and never logged by the server.

## Configuration (env)

| Var | Default | Meaning |
|---|---|---|
| `FLOOR_SYNC_SERVER` | `http://localhost:2567` | Base URL of your PixelOffice server. |
| `FLOOR_SYNC_INTERVAL` | `20000` | How often (ms) to check the SSID. Min 1000. |
| `FLOOR_SYNC_PAIR_CODE` | _(unset)_ | Pairing code shown in PixelOffice Settings after you enable floor sync. When set, sent as `body.pairCode` so reports match your session by code instead of IP (works behind shared WiFi / NAT / VPN / Docker / multiple tabs). |
| `FLOOR_SYNC_SECRET` | _(unset)_ | Optional shared secret, sent as `body.secret`. Set this only if your operator configured `FLOOR_SYNC_SECRET` on the server. |
| `FLOOR_SYNC_FAKE_SSID` | _(unset)_ | Testing override: report this literal SSID instead of reading WiFi (lets the companion run headless / in CI). |

The companion only POSTs when the SSID **changes** since the last check, so it's
quiet on the network and in your terminal. Press `Ctrl+C` to stop.

## How it reads the SSID

- **Linux:** `nmcli -t -f active,ssid dev wifi` (the active `yes:` line).
- **macOS:** best-effort across `airport -I` (older), `system_profiler
  SPAirPortDataType`, and `wdutil info` (newer macOS deprecated `airport`).
- **Windows:** `netsh wlan show interfaces` (the `SSID` line, not `BSSID`).

If Wi-Fi is off or the operating system cannot read a network name, the helper
has no observation to report.

## Troubleshooting

- **"Floor sync server responded" but the avatar stays put.** This line confirms
  that the server answered. It does not confirm which session received the
  report. Check that the intended tab is open, that **Sync my floor** is
  enabled and that your network is mapped to an existing floor. An avatar
  already on that floor may have no reason to move. The helper omits match
  counts, network names and floor details from its output.
- **Shared office network or multiple tabs.** The current fallback can match
  other opted-in sessions. Leave sync off and use the in-office elevators until
  the session-only pairing rollout is complete.
- **"Floor sync authorization failed."** Verify the configured deployment
  secret with the operator. Keep it out of support messages and screenshots.
- **"Cannot reach the office."** Check the configured server and network
  connection. If the process has stopped, restart it after correcting the setup.

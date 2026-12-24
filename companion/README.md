# Optional Wi-Fi helper

Use this if your administrator configured Wi-Fi names for the office. It runs in the foreground with Node.js 22 or later and has no npm dependencies. You can keep using PixelOffice without it.

## Pair one browser tab

1. Ask your administrator for the exact HTTPS address and a trusted copy of the helper. Verify the address before entering a code. Set the server address in the terminal where you will run the helper.
2. In PixelOffice, open **Settings → Sync my floor → Pair a Wi-Fi helper**. Choose **Show pairing code**.
3. Run the helper from the repository root and type or paste the code at its prompt. It expires in two minutes. Do not put the code on the command line.
4. The terminal confirms pairing and Settings shows the result. **Replace helper** disconnects the old helper as soon as a fresh code is issued.

PowerShell

```powershell
$env:FLOOR_SYNC_SERVER = 'https://office.example'
node companion/floor-sync.mjs
```

Linux or macOS

```sh
FLOOR_SYNC_SERVER=https://office.example node companion/floor-sync.mjs
```

For a local development office, `npm run companion` uses `http://localhost:2567`. Plain HTTP works only on direct loopback. Do not disable certificate verification. For an internal certificate authority, set `FLOOR_SYNC_CA` to the path of the CA's PEM file before starting the helper. Ask your administrator for this file. The old insecure override is rejected.

## What gets shared

The helper first exchanges the code for an in-memory credential. It then reads the current Wi-Fi name with operating-system utilities and sends it to the configured office, normally every 20 seconds. Reads run sequentially. The office receives an unavailable indication if a read fails. No history file is written. A remote network changes the badge without moving you. Read the [operator guide](../docs/SSID-FLOOR-SYNC.md) for the exact matching rules.

**Stop with Ctrl+C and turn off sync in Settings.** Turning it off clears your badge and revokes the helper immediately. A disconnected helper exits when the server next rejects its token. A connection outage can delay that rejection. Restarting the helper, reconnecting the browser, signing out, refreshing a code or reaching the 24-hour limit requires pairing again.

## Troubleshooting

- If pairing fails, check the configured address, trusted CA and whether your administrator requires an additional `FLOOR_SYNC_SECRET`. Obtain it through your organization's approved secret distribution channel. Request another code after correcting the configuration.
- Wi-Fi detection is best effort. Check OS permissions and available tools. Linux uses NetworkManager or local wireless tools, Windows uses `netsh`, and macOS uses its network utilities. Ethernet alone, localized utility output and OS privacy restrictions can prevent a reading. You can still navigate manually.
- A deployment launcher can provide `FLOOR_SYNC_PAIR_CODE` through a one-use environment value. Avoid shell history and persistent files. The default prompt is preferable. `FLOOR_SYNC_INTERVAL` accepts milliseconds from 1,000 to 3,600,000. Keep the default unless an administrator recommends otherwise.
- For local tests only, set `FLOOR_SYNC_FAKE_SSID` to a synthetic name or an empty string for an unavailable reading. This bypasses real Wi-Fi inspection. Remove it after testing.

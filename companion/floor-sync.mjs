#!/usr/bin/env node
// Optional, foreground helper. Read Wi-Fi only after a one-time exchange.
// No cookies, persisted credentials, location cache, redirects or telemetry.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import http from "node:http";
import https from "node:https";

const execFileAsync = promisify(execFile);
const interval = Number(process.env.FLOOR_SYNC_INTERVAL);
const INTERVAL = Number.isInteger(interval) && interval >= 1000 && interval <= 3600000 ? interval : 20000;
const SECRET = process.env.FLOOR_SYNC_SECRET?.trim() || undefined;
const FAKE_SSID = process.env.FLOOR_SYNC_FAKE_SSID;
const CODE = process.env.FLOOR_SYNC_PAIR_CODE;
// Child processes that inspect the adapter never need pairing credentials.
delete process.env.FLOOR_SYNC_PAIR_CODE;
delete process.env.FLOOR_SYNC_SECRET;

function connection() {
  const url = new URL(process.env.FLOOR_SYNC_SERVER || "http://localhost:2567");
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
      process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0" ||
      /^(true|1|yes|on)$/i.test(process.env.FLOOR_SYNC_INSECURE?.trim() || "")) {
    throw new Error();
  }
  const path = process.env.FLOOR_SYNC_CA?.trim();
  const ca = path ? readFileSync(path) : undefined;
  if (ca && (!ca.length || url.protocol !== "https:")) throw new Error();
  url.pathname = url.pathname.replace(/\/+$/, "") + "/api/location/";
  return { url, ca };
}

async function pairingCode() {
  if (CODE !== undefined) return CODE;
  process.stdout.write("Enter the code from PixelOffice Settings (input hidden).\n");
  const input = process.stdin;
  const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const reader = createInterface({ input, output, terminal: Boolean(input.isTTY), historySize: 0 });
  reader.on("SIGINT", () => reader.close());
  try {
    for await (const line of reader) return line;
    return "";
  } finally {
    reader.close();
    input.pause();
  }
}

async function tryExec(cmd, args) {
  try {
    const { stdout } = await execFileAsync(cmd, args, { timeout: 8000, windowsHide: true });
    return stdout || "";
  } catch {
    return "";
  }
}

async function readSsidLinux() {
  // 1) NetworkManager nmcli
  const out = await tryExec("nmcli", ["-t", "-e", "no", "-f", "active,ssid", "dev", "wifi", "--rescan", "no"]);
  for (const line of out.split("\n")) {
    if (line.startsWith("yes:")) {
      const ssid = line.slice("yes:".length).trim();
      if (ssid) return ssid;
    }
  }

  // 2) wireless-tools iwgetid
  const iwgetid = (await tryExec("iwgetid", ["-r"])).trim();
  if (iwgetid) return iwgetid;

  // 3) wpa_cli status
  const wpa = await tryExec("wpa_cli", ["status"]);
  const wpaMatch = wpa.match(/^ssid=(.+)$/m);
  if (wpaMatch && wpaMatch[1].trim()) return wpaMatch[1].trim();

  // 4) iw dev link
  const iw = await tryExec("iw", ["dev"]);
  const ifaceMatch = iw.match(/Interface\s+([^\s]+)/);
  if (ifaceMatch) {
    const link = await tryExec("iw", ["dev", ifaceMatch[1], "link"]);
    const ssidMatch = link.match(/SSID:\s*(.+)$/m);
    if (ssidMatch && ssidMatch[1].trim()) return ssidMatch[1].trim();
  }

  return "";
}

async function readSsidMac() {
  // 1) networksetup -getairportnetwork (works cleanly across macOS Sonoma, Sequoia, and older).
  const ports = await tryExec("networksetup", ["-listallhardwareports"]);
  const portMatch = ports.match(/Hardware Port:\s*Wi-Fi\s*\nDevice:\s*(en\d+)/i);
  const wifiIface = portMatch ? portMatch[1] : "en0";
  const netOut = await tryExec("networksetup", ["-getairportnetwork", wifiIface]);
  const netMatch = netOut.match(/Current Wi-Fi Network:\s*(.+)$/m);
  if (netMatch && netMatch[1].trim() && !/not associated/i.test(netMatch[1])) {
    return netMatch[1].trim();
  }

  // 2) Legacy airport -I (works on older macOS).
  const airport = await tryExec(
    "/System/Library/PrivateFrameworks/Apple80211.framework/Versions/Current/Resources/airport",
    ["-I"]
  );
  const airportMatch = airport.match(/^\s*SSID:\s*(.+)$/m);
  if (airportMatch && airportMatch[1].trim()) return airportMatch[1].trim();

  // 3) system_profiler SPAirPortDataType.
  const sp = await tryExec("system_profiler", ["SPAirPortDataType"]);
  const spMatch = sp.match(/Current Network Information:\s*\n\s*(.+?):\s*\n/);
  if (spMatch && spMatch[1].trim()) return spMatch[1].trim();

  // 4) wdutil info.
  const wd = await tryExec("wdutil", ["info"]);
  const wdMatch = wd.match(/^\s*SSID\s*:\s*(.+)$/m);
  if (wdMatch) {
    const ssid = wdMatch[1].trim();
    if (ssid && ssid !== "<redacted>") return ssid;
  }
  return "";
}

async function readSsidWindows() {
  // 1) netsh wlan show interfaces
  const out = await tryExec("netsh", ["wlan", "show", "interfaces"]);
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*SSID\s*:\s*(.+)$/);
    if (m && !/BSSID/i.test(line)) {
      const ssid = m[1].trim();
      if (ssid) return ssid;
    }
  }

  // A Windows network profile can be wired, renamed or stale. Never treat
  // the profile name as the current wireless network.
  return "";
}

async function readSsid() {
  if (FAKE_SSID !== undefined) return FAKE_SSID;
  switch (process.platform) {
    case "linux":
      return readSsidLinux();
    case "darwin":
      return readSsidMac();
    case "win32":
      return readSsidWindows();
    default:
      return "";
  }
}

function post({ url, ca }, action, fields, token) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ ...fields, secret: SECRET });
    const transport = url.protocol === "https:" ? https : http;
    const request = transport.request(new URL(action, url), {
      method: "POST", ca, rejectUnauthorized: true, agent: false,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        ...(token ? { Authorization: "Bearer " + token } : {}),
      },
    }, (response) => {
      let data = "";
      response.setEncoding("utf8");
      response.on("error", reject);
      response.on("data", (part) => {
        data += part;
        if (data.length > 4096) response.destroy(new Error());
      });
      response.on("end", () => {
        let result;
        try { result = JSON.parse(data); } catch { /* inspect status only */ }
        resolve({ status: response.statusCode, result });
      });
    });
    const deadline = setTimeout(() => request.destroy(new Error()), 10000);
    request.on("error", reject);
    request.on("close", () => clearTimeout(deadline));
    request.end(body);
  });
}

function stop(message) {
  console.error(message);
  process.exitCode = 1;
}

async function run() {
  let server;
  try { server = connection(); }
  catch { return stop("Check the server address and trusted CA. Verified HTTPS is required outside loopback."); }
  if (process.argv.length > 2) return stop("Start without arguments and enter the code at the prompt.");
  const code = (await pairingCode()).trim().toUpperCase();
  if (!/^[23456789A-HJ-NP-Z]{10}$/.test(code)) return stop("Enter a fresh pairing code from Settings.");

  const pair = await post(server, "pair", { code }).catch(() => null);
  const token = pair?.result?.token;
  if (pair?.status !== 200 || typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    return stop("Pairing failed. Check your connection and deployment settings, then request a fresh code.");
  }
  console.log("Paired. Floor sync started. Press Ctrl+C to stop.");
  for (let sequence = 1; ; sequence++) {
    const ssid = (await readSsid()).trim();
    const observation = ssid && ssid.length <= 128 && ssid !== "<redacted>" ? { ssid } : { unavailable: true };
    const reply = await post(server, "floor-report", { sequence, ...observation }, token).catch(() => null);
    if (reply && [401, 403].includes(reply.status)) {
      return stop("Authorization ended. Pair again from Settings.");
    }
    if (reply?.status !== 200 || reply.result?.ok !== true) {
      console.warn("Report unavailable. Retrying.");
    }
    await sleep(INTERVAL);
  }
}

process.on("SIGINT", () => {
  console.log("Floor sync stopped.");
  process.exit(0);
});
run().catch(() => stop("Floor sync stopped. Check the deployment settings."));

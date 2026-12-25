/** Require a WebSocket origin without embedded credentials. Only local dev
 * can use plaintext WS. Compare normalized URLs across config and grant. */
export function mediaServerUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || /[\s\\?#]/.test(raw) || !/^wss?:\/\//.test(raw)) return;
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.hash || url.search) return;
    if (url.protocol === "ws:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return;
    return url.href;
  } catch { return; }
}

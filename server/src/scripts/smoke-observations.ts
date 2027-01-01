/** Only our fixed descriptions are printed; raw transport responses may
 * include private URLs, messages or tokens. */
export class StepTimeout extends Error {}

/** Resolve when a collected protocol message matches, otherwise fail. The
 * outer #66 runner owns the hard total deadline and cleanup. */
export function waitFor<T>(
  describe: string,
  poll: () => T | undefined,
  timeoutMs = 7000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      let v: T | undefined;
      try { v = poll(); } catch (error) { reject(error); return; }
      if (v !== undefined && v !== null && v !== false) {
        resolve(v as T);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new StepTimeout(`timeout waiting for ${describe}`));
        return;
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

type Creation = "event" | "meeting";
type Reply = Pick<Response, "status" | "json">;

function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key] : undefined;
}

function resourceId(payload: unknown, resource: Creation): string | undefined {
  const id = field(field(payload, resource), "id");
  // Treat ids as opaque. No normalization or inference from titles/messages.
  return typeof id === "string" && id.trim().length > 0 ? id : undefined;
}

/** A joined socket can precede the live roster entry used by Calendar.
 * Use the first welcome from this room before sending the one connect. */
export async function connectCalendarAfterWelcome(
  sessionId: string,
  welcomes: readonly unknown[],
  connect: () => Promise<void>,
  status: () => Promise<Pick<Response, "ok" | "json">>,
): Promise<void> {
  if (!sessionId) throw new Error("Missing room session");
  const welcome = await waitFor("Calendar WELCOME", () => welcomes[0]);
  if (field(field(welcome, "self"), "sessionId") !== sessionId) {
    throw new Error("WELCOME does not match the joined session");
  }
  if (field(field(welcome, "integrations"), "googleCalendar") !== true) {
    throw new Error("WELCOME does not advertise Google Calendar");
  }
  await connect();
  const response = await status().catch(() => null);
  if (!response?.ok || field(await response.json().catch(() => null), "connected") !== true) {
    throw new Error("Calendar status did not confirm connection");
  }
}

/** Ordinary protocol smoke runs only against a disposable office-only server.
 * A mounted Calendar status route rejects a missing session (not this exact
 * absent-route reply), without looking up grants or calling a provider. */
export async function assertOfficeOnly(response: Reply): Promise<void> {
  if (response.status !== 404 || field(await response.json(), "error") !== "Not found") {
    throw new Error("Protocol smoke requires a disposable office-only server");
  }
}

/** Register the observation window before the POST. An exact successful
 * resource receipt is mandatory even if a notification arrives before the
 * HTTP response; no previously buffered unrelated resource can substitute. */
export async function createdAndObserved(
  resource: Creation,
  request: () => Promise<Reply>,
  messages: readonly unknown[],
): Promise<string> {
  const from = messages.length;
  const response = await request();
  if (response.status !== 201) throw new Error("Creation request did not return 201");
  const body: unknown = await response.json();
  const id = resourceId(body, resource);
  // An external provider receipt and the local office meeting have different
  // IDs. Refuse an external receipt; the separate provider-stub smoke owns it.
  if (!id || (resource === "meeting" && field(body, "source") !== "mock")) {
    throw new Error("Missing authoritative office creation receipt");
  }
  await waitFor(resource === "event" ? "EVENT_CREATED" : "MEETING_STARTED", () => {
    for (let i = from; i < messages.length; i++) {
      if (resourceId(messages[i], resource) === id) return id;
    }
    return undefined;
  });
  return id;
}

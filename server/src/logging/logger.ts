// Diagnostics describe service health. Do not accept arbitrary labels, error
// objects, user fields, activity events or format strings from call sites.
export type LogLevel = "debug" | "info" | "warn" | "error";
const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const DIAGNOSTICS = {
  "http.request_failed": "error",
  "realtime.unavailable": "error",
  "realtime.transport_error": "error",
  "realtime.transport_warning": "warn",
  "profile.write_failed": "warn",
  "calendar.create_fallback": "warn",
  "auth.greythr_rejected": "warn",
  "auth.greythr_unavailable": "warn",
  "livekit.token_failed": "error",
  "layout.storage_fallback": "warn",
  "layout.notification_failed": "warn",
  "layout.recovery_failed": "warn",
  "postgres.client_failed": "error",
  "postgres.health_failed": "error",
  "postgres.readiness_unverified": "warn",
  "postgres.migration_fallback": "warn",
  "redis.client_failed": "error",
  "redis.health_failed": "error",
  "redis.ready_check_acl_skipped": "warn",
  "redis.close_unconfirmed": "warn",
  "redis.grants_fallback": "warn",
} as const satisfies Record<string, LogLevel>;

export function diagnostic(event: keyof typeof DIAGNOSTICS, status?: number): void {
  if (!Object.hasOwn(DIAGNOSTICS, event)) return;
  const level = DIAGNOSTICS[event];
  const raw = (process.env.LOG_LEVEL ?? "info").toLowerCase();
  const minimum = Object.hasOwn(LEVELS, raw) ? LEVELS[raw as LogLevel] : LEVELS.info;
  if (LEVELS[level] < minimum) return;
  const suffix = status !== undefined && Number.isInteger(status) && status >= 400 && status <= 599
    ? " status=" + status : "";
  const line = new Date().toISOString() + " " + level.toUpperCase() + " [PixelOffice] " + event + suffix;
  if (level === "error") console.error(line);
  else console.warn(line);
}

// Transport log arguments can include a raw frame, room ID or provider stack.
// Drop the arguments at the boundary, including for informational channels.
export const transportLogger = {
  debug() {},
  trace() {},
  info() {},
  warn() { diagnostic("realtime.transport_warning"); },
  error() { diagnostic("realtime.transport_error"); },
};

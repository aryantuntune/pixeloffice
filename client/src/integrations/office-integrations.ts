import type { OfficeIntegrationCapabilities } from "@pixeloffice/shared";

/** An explicit false disables only its own feature. Missing/malformed fields
 * are legacy unknown, not an inference from another provider or feature. */
export function integrationPolicy(value: unknown): OfficeIntegrationCapabilities {
  const input = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  const result: OfficeIntegrationCapabilities = {};
  for (const name of ["hrSignIn", "attendance", "googleCalendar"] as const) {
    if (typeof input[name] === "boolean") result[name] = input[name];
  }
  return result;
}

export function absentLegacyRoute(status: number, body: unknown): boolean {
  // The actual /api fallback uses only this fixed JSON error. "Unknown
  // session", other 404s, 401/403/429/503 and transport failures are not absence.
  if (status !== 404 || !body || typeof body !== "object" || Array.isArray(body)) return false;
  const entries = Object.entries(body);
  return entries.length === 1 && entries[0][0] === "error" && entries[0][1] === "Not found";
}

export function linkedHrForOfficeLogout(userId: string, policy: OfficeIntegrationCapabilities): boolean {
  return policy.hrSignIn !== false && userId.startsWith("greythr:") && userId.length > "greythr:".length;
}

type Handle = { destroy(): void };
type AttendanceHandle = Handle & { clearConfirmation?(): void };
/** One WELCOME owns at most one view of each optional integration. Destroy
 * both immediately on connection retirement, and replace before remount. */
export class OfficeIntegrationWidgets {
  private handles: Handle[] = [];
  private attendance?: AttendanceHandle;
  private attendanceLock?: { open: boolean; notify(open: boolean): void };
  clearAttendanceConfirmation() { this.attendance?.clearConfirmation?.(); }
  replace(
    policy: OfficeIntegrationCapabilities,
    factories: { calendar(): Handle; attendance(onOpenChange: (open: boolean) => void): AttendanceHandle },
    onAttendanceOpenChange: (open: boolean) => void = () => {},
  ) {
    this.dispose();
    try {
      if (policy.googleCalendar !== false) this.handles.push(factories.calendar());
      if (policy.attendance !== false) {
        // This exact registration owns the attendance input lock even if the
        // connection has just become stale. Its teardown releases before a
        // replacement may acquire; detached closures can never clear a new lock.
        const lock = { open: false, notify: onAttendanceOpenChange };
        this.attendanceLock = lock;
        this.attendance = factories.attendance(open => {
          if (this.attendanceLock !== lock || lock.open === open) return;
          lock.open = open;
          lock.notify(open);
        });
        this.handles.push(this.attendance);
      }
    } catch (error) { this.dispose(); throw error; }
  }
  dispose() {
    const retired = this.handles;
    const lock = this.attendanceLock;
    this.handles = [];
    this.attendance = undefined;
    this.attendanceLock = undefined;
    if (lock?.open) {
      lock.open = false;
      lock.notify(false);
    }
    for (const handle of retired.reverse()) handle.destroy();
  }
}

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
  return status === 404 && !!body && typeof body === "object" &&
    "error" in body && body.error === "Not found";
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
  clearAttendanceConfirmation() { this.attendance?.clearConfirmation?.(); }
  replace(policy: OfficeIntegrationCapabilities, factories: { calendar(): Handle; attendance(): AttendanceHandle }) {
    this.dispose();
    try {
      if (policy.googleCalendar !== false) this.handles.push(factories.calendar());
      if (policy.attendance !== false) {
        this.attendance = factories.attendance();
        this.handles.push(this.attendance);
      }
    } catch (error) { this.dispose(); throw error; }
  }
  dispose() {
    const retired = this.handles;
    this.handles = [];
    this.attendance = undefined;
    for (const handle of retired.reverse()) handle.destroy();
  }
}

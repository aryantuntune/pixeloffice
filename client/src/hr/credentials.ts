import { DEPARTMENTS, type Department } from "@pixeloffice/shared";
import { HrRequest, type HrReply } from "./request";

/** Retire only the two old application entries. Never read or migrate them.
 * Storage itself may be denied, and either removal can fail independently. */
export function forgetLegacyHrLogin(storage: () => Pick<Storage, "removeItem"> = () => localStorage) {
  for (const field of ["pixeloffice.greythr.password", "pixeloffice.greythr.loginId"]) {
    try { storage().removeItem(field); } catch { /* storage unavailable */ }
  }
}

export function signInProblem(status: number) {
  if (status === 401 || status === 400) return "Check your greytHR details and try again.";
  if (status === 403) return "This account does not have access. Check with your administrator.";
  if (status === 429) return "Too many attempts. Wait a moment before trying again.";
  return "Could not confirm greytHR sign-in. Check your connection and try again.";
}

export interface HrIdentity { token: string; name: string; department: Department }

function identity(reply: HrReply): HrIdentity | undefined {
  const data = reply.body as { token?: unknown; profile?: { name?: unknown; department?: unknown } } | null;
  const name = data?.profile?.name, department = data?.profile?.department;
  if (reply.status !== 200 || typeof data?.token !== "string" || !data.token.trim() ||
      typeof name !== "string" || !name.trim() || !DEPARTMENTS.includes(department as Department)) return;
  return { token: data.token, name, department: department as Department };
}

export class HrSignIn {
  private readonly request: HrRequest;
  private generation = 0;

  constructor(private readonly base: string, fetchFn?: typeof fetch) {
    this.request = new HrRequest(fetchFn);
  }

  cancel() {
    this.generation++;
    this.request.cancel();
  }

  submit(employee: string, password: string, subdomain?: string): Promise<HrIdentity | string | undefined> {
    const loginId = employee.trim();
    if (this.request.busy) return Promise.resolve(undefined);
    if (!loginId || !password) return Promise.resolve("Enter your employee number and password.");
    const generation = ++this.generation;
    return this.request.send(this.base + "/api/auth/greythr/login", undefined, {
      loginId, password, subdomain: subdomain || undefined,
    }).then(reply => {
      if (reply && generation === this.generation) return identity(reply) ?? signInProblem(reply.status);
    });
  }
}

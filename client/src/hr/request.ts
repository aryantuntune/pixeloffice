// greytHR's ESS proxy can take up to 120 seconds for explicit sign-in.
// Share the session-owned request machinery without imposing the long HR
// action deadline on unrelated optional integrations.
import { OwnedJsonRequest } from "../net/owned-json-request";
export type { OwnedJsonReply as HrReply } from "../net/owned-json-request";
export class HrRequest extends OwnedJsonRequest {
  constructor(request?: typeof fetch) { super(request, 125_000); }
}

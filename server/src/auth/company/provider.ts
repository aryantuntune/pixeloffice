/** The return address is server-owned. An offer holds its private redemption
 * context on this process, never in the URL or the browser session. */
export const companyCallback = "/api/auth/company/callback";

export interface CompanyMember {
  readonly id: string;
  readonly name: string;
  readonly email: string | null;
}

export interface CompanyOffer {
  readonly authorizationUrl: string;
  redeem(code: string, issuer?: string): Promise<CompanyMember | null>;
}

export interface CompanyProvider {
  offer(state: string): Promise<CompanyOffer | null>;
}

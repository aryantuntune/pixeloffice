import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

/** Only a tenant- and app-specific Microsoft subject can identify a named
 * grant. The caller has obtained the UserInfo subject via the code exchange. */
export interface MicrosoftSubjectVerifier {
  verify(token: unknown, subject: string, nonce?: string): Promise<void>;
}

function isRegistration(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export function microsoftSubjectVerifier(
  tenantId: string, applicationId: string, keyResolver?: JWTVerifyGetKey,
): MicrosoftSubjectVerifier | undefined {
  if (!isRegistration(tenantId) || !isRegistration(applicationId)) return;
  const tenant = tenantId.toLowerCase();
  const audience = applicationId.toLowerCase();
  const authority = "https://login.microsoftonline.com/" + tenant;
  const keys = keyResolver ?? createRemoteJWKSet(new URL(authority + "/discovery/v2.0/keys"), {
    timeoutDuration: 5_000,
  });
  return {
    async verify(token, subject, nonce) {
      if (typeof token !== "string" || !nonce || !subject.trim()) throw new Error("Missing Microsoft identity");
      const { payload } = await jwtVerify(token, keys, {
        algorithms: ["RS256"], issuer: authority + "/v2.0", audience, subject,
        requiredClaims: ["iat", "exp", "nonce", "tid", "ver"], clockTolerance: 5, maxTokenAge: "10m",
      });
      if (payload.aud !== audience || payload.tid !== tenant || payload.ver !== "2.0" ||
          payload.nonce !== nonce || (payload.azp !== undefined && payload.azp !== audience)) {
        throw new Error("Microsoft identity mismatch");
      }
    },
  };
}

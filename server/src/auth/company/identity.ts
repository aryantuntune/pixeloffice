/** OpenID Connect Core §2 defines sub as a locally unique, case-sensitive,
 * at-most-255-character ASCII value. Keep punctuation and significant spaces. */
export function isSubject(value: unknown): value is string {
  return typeof value === "string" && value.length <= 255 && !!value.trim() && !/[^ -~]/.test(value);
}

/** Exact configured HTTPS URLs. Reject any spelling the URL parser would
 * normalize into a different endpoint, or that already supplies parameters. */
export function trustedUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 512 || /[^!-~]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !/[?#]/.test(value) &&
      (value === url.href || value === url.origin);
  } catch {
    return false;
  }
}

export function isIssuer(value: unknown): value is string {
  return trustedUrl(value) && value.length <= 255 && !value.includes("/.well-known/");
}

/** Two canonical, reversible components. Dot is outside the base64url alphabet.
 * At most 686 ASCII bytes, including namespace, inside the text primary key. */
export function companyId(issuer: string, subject: string): string {
  if (!isIssuer(issuer) || !isSubject(subject)) throw new Error("Invalid company identity");
  return "oidc:" + Buffer.from(issuer).toString("base64url") + "." + Buffer.from(subject).toString("base64url");
}

export function isCompanyId(value: string): boolean {
  if (!/^oidc:[A-Za-z0-9_-]{1,340}\.[A-Za-z0-9_-]{1,340}$/.test(value)) return false;
  const [issuer, subject] = value.slice(5).split(".").map(part => Buffer.from(part, "base64url").toString("utf8"));
  return isIssuer(issuer) && isSubject(subject) && companyId(issuer, subject) === value;
}

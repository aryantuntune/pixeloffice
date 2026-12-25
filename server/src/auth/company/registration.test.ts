import { describe, expect, it, vi } from "vitest";
import { companyId, isCompanyId, isIssuer, isSubject } from "./identity";
import { companyPolicy } from "./registration";

const settings = {
  OIDC_ENABLED: "true", OIDC_ISSUER: "https://id.example.test/realm",
  OIDC_CLIENT_ID: "office", OIDC_CLIENT_SECRET: "example",
  OAUTH_REDIRECT_BASE: "https://app.example.test/",
  OIDC_ALLOWED_SUBJECTS: JSON.stringify(["Mixed,Case", " member ", "sub:one"]),
};

describe("company identity and registration", () => {
  it("is opt-in and independent of ordinary OAuth, with HR remaining exclusive", () => {
    const warn = vi.fn();
    for (const env of [{}, { OIDC_ISSUER: "" }, { ...settings, OIDC_ENABLED: "false" }]) {
      const policy = companyPolicy(env, warn);
      expect(policy.requested).toBe(false);
      expect(policy.registration).toBeUndefined();
      expect(policy.allows("google")).toBe(true);
    }
    expect(companyPolicy({ GREYTHR_LOGIN_ENABLED: "true" }, warn).allows("microsoft")).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it("supports exact subject assignment and explicitly scoped alternatives", () => {
    const policy = companyPolicy({ ...settings, OIDC_LABEL: "email", OIDC_ALSO_ALLOW: "microsoft" });
    expect(policy.requested).toBe(true);
    expect(policy.allows("google")).toBe(false);
    expect(policy.allows("microsoft")).toBe(true);
    const reg = policy.registration!;
    expect(reg.origin).toBe("https://app.example.test");
    expect(reg.label).toBe("email");
    for (const value of ["Mixed,Case", " member ", "sub:one"]) expect(reg.admits(value, null)).toBe(true);
    for (const value of ["mixed,case", "member", "sub"]) expect(reg.admits(value, true)).toBe(false);
  });

  it("compares only the exact issuer-controlled assignment", () => {
    const policy = companyPolicy({
      ...settings, OIDC_ALLOWED_SUBJECTS: "", OIDC_REQUIRED_ASSIGNMENT: "office:staff",
    });
    const reg = policy.registration!;
    expect(reg.admits("any", "office:staff")).toBe(true);
    for (const other of [true, undefined, 12, ["office:staff"], "OFFICE:STAFF", " office:staff"]) {
      expect(reg.admits("office:staff", other)).toBe(false);
    }
  });

  it.each([
    { OIDC_ENABLED: undefined }, { OIDC_ENABLED: "True" }, { OIDC_CLIENT_ID: "" }, { OIDC_CLIENT_SECRET: "" },
    { OIDC_LABEL: "freeform" }, { OIDC_REQUIRED_ASSIGNMENT: "both" }, { OIDC_ALSO_ALLOW: "google,extra" },
    { OIDC_ALLOWED_SUBJECTS: "" }, { OIDC_ALLOWED_SUBJECTS: '["*"]' }, { OIDC_ALLOWED_SUBJECTS: '["ok", 5]' },
    { OIDC_ALLOWED_SUBJECTS: "{" }, { OIDC_ALLOWED_SUBJECTS: "[]" }, { OIDC_ALLOWED_SUBJECTS: '[""]' },
    { OAUTH_REDIRECT_BASE: "http://dev.test" }, { OAUTH_REDIRECT_BASE: "https://example.test/other" },
    { CLIENT_APP_URL: "https://other.example.test/app" }, { OIDC_TOKEN_ENDPOINT: "http://id.example.test" },
    { OIDC_ISSUER: "https://issuer.example.test/?query" }, { OIDC_JWKS_URI: "https://example.test#keys" },
    { GREYTHR_LOGIN_ENABLED: "true", OIDC_ALSO_ALLOW: "google,microsoft" },
  ])("fails closed on conflicting or incomplete settings %#", patch => {
    const warn = vi.fn();
    const policy = companyPolicy({ ...settings, ...patch }, warn);
    expect(policy.requested).toBe(true);
    expect(policy.registration).toBeUndefined();
    expect(policy.allows("google")).toBe(false);
    expect(policy.allows("microsoft")).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("example");
  });

  it("rejects rewritten metadata addresses and invalid subjects", () => {
    for (const value of ["ftp://id.test", "https://name@id.test", "https://id.test/a/../b",
      "https://id.test/.well-known/a", "https://id.test?next", "https://id.test/" + "x".repeat(256)]) {
      expect(isIssuer(value)).toBe(false);
    }
    for (const value of ["", " ", "\u0000", "Ö", "a".repeat(256), 1]) expect(isSubject(value)).toBe(false);
  });

  it("has distinct bounded IDs even with punctuation, trailing slashes and significant case", () => {
    const ids = ["https://id.test", "https://id.test/", "https://id.test/a", "https://other.test"].flatMap(
      issuer => ["b", "B", " b", "/a.b", "b,c:*?", "b "].map(sub => companyId(issuer, sub)),
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every(isCompanyId)).toBe(true);
    expect(isCompanyId(ids[0] + "=")).toBe(false);
    expect(isCompanyId("oidc:x.y")).toBe(false);
    const longest = companyId("https://id.test/".padEnd(255, "a"), "b".repeat(255));
    expect(longest.length).toBe(686);
    expect(isCompanyId(longest)).toBe(true);
  });
});

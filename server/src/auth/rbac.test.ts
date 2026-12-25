import { describe, expect, it, vi } from "vitest";
import type { OAuthIdentity, OAuthProviderId } from "./oauth-provider";
import { createRolePolicy, hasRole } from "./rbac";

function verified(subject: string, grantProvider: OAuthProviderId = "google"): OAuthIdentity {
  return { name: "Member", email: "person@example.invalid", subject, grantProvider };
}

describe("office role policy", () => {
  it("makes no grants by default and keeps the existing signed role order", () => {
    const roles = createRolePolicy({});
    expect(roles.oauth("google", verified("first"))).toEqual({ role: "member", accountIdEligible: true });
    expect(roles.greytHr("first@example.invalid", false)).toBe("member");
    expect(hasRole("superadmin", "admin")).toBe(true);
    expect(hasRole("admin", "superadmin")).toBe(false);
    expect(hasRole("member", "admin")).toBe(false);
  });

  it("matches only exact opaque subjects with provider proof and owner precedence", () => {
    const roles = createRolePolicy({
      OFFICE_OWNER_IDS: " google:AbC, google:AbC, microsoft:id-2  ",
      OFFICE_ADMIN_IDS: "google:AbC,google:abc, microsoft:id-3",
    });
    const google = (subject: string) => roles.oauth("google", verified(subject)).role;
    expect(google("AbC")).toBe("superadmin");
    expect(google("abc")).toBe("admin");
    expect(google("ABC")).toBe("member");
    expect(google(" AbC")).toBe("member");
    expect(roles.oauth("google", { ...verified("AbC"), email: "new@example.invalid" }).role).toBe("superadmin");
    expect(roles.oauth("microsoft", verified("AbC", "microsoft")).role).toBe("member");
    expect(roles.oauth("microsoft", verified("id-2", "microsoft")).role).toBe("superadmin");
    expect(roles.oauth("microsoft", verified("id-3", "microsoft")).role).toBe("admin");
    expect(roles.oauth("microsoft", verified("id-2")).role).toBe("member");
    expect(roles.oauth("microsoft", { ...verified("id-2"), grantProvider: undefined }))
      .toEqual({ role: "member", accountIdEligible: false });
  });

  it("honors only verified Google and existing greytHR email compatibility or HR manager status", () => {
    const roles = createRolePolicy({ ADMIN_EMAILS: " ,PERSON@example.invalid, other@example.invalid, " });
    expect(roles.oauth("google", verified("sample")).role).toBe("admin");
    expect(roles.oauth("google", { ...verified("sample"), grantProvider: undefined }).role).toBe("member");
    expect(roles.oauth("microsoft", verified("sample", "microsoft")).role).toBe("member");
    expect(roles.greytHr(" Person@example.invalid ", false)).toBe("admin");
    expect(roles.greytHr("", true)).toBe("admin");
    expect(roles.greytHr("", false)).toBe("member");
  });

  it.each(["greythr:101", "101", "unknown:s", "Google:abc", "google:", "google:*",
    "google:a?", "google:two words", "google:a\nb", "microsoft:id\u0000", "google:é",
    "google:" + "x".repeat(256), "", ",google:ok"])("rejects the whole malformed list for %j without exposing its contents", raw => {
    const warn = vi.fn();
    const roles = createRolePolicy({
      OFFICE_OWNER_IDS: "google:private," + raw, OFFICE_ADMIN_IDS: "microsoft:valid",
    }, warn);
    expect(roles.oauth("google", verified("private")).role).toBe("member");
    expect(roles.oauth("microsoft", verified("valid", "microsoft")).role).toBe("admin");
    expect(warn.mock.calls).toEqual([["[PixelOffice] Invalid OFFICE_OWNER_IDS. No grants from this setting."]]);
  });

  it("keeps settings independent and private once built", () => {
    const env = { OFFICE_OWNER_IDS: "google:abc", OFFICE_ADMIN_IDS: "microsoft:*,google:def" };
    const warn = vi.fn();
    const first = createRolePolicy(env, warn);
    env.OFFICE_OWNER_IDS = "  ";
    env.OFFICE_ADMIN_IDS = "google:def";
    const second = createRolePolicy(env, warn);
    expect(first.oauth("google", verified("abc")).role).toBe("superadmin");
    expect(first.oauth("google", verified("def")).role).toBe("member");
    expect(second.oauth("google", verified("abc")).role).toBe("member");
    expect(second.oauth("google", verified("def")).role).toBe("admin");
    expect(warn.mock.calls).toEqual([["[PixelOffice] Invalid OFFICE_ADMIN_IDS. No grants from this setting."]]);
    expect(JSON.stringify(first)).toBe("{}");
    expect(Object.isFrozen(first)).toBe(true);
  });
});

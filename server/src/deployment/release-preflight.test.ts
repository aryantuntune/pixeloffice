import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const entry=fileURLToPath(new URL("../scripts/deployment-preflight.ts",import.meta.url));
const loader=createRequire(import.meta.url).resolve("tsx/cjs");
const fixture={
  OFFICE_DEPLOYMENT_PROFILE:"enterprise", AUTH_REQUIRED:"true", TRUST_PROXY:"true",
  JWT_SECRET:createHash("sha256").update("pixeloffice public standalone release fixture").digest("hex"),
  DATABASE_URL:"postgres://fixture:fixture-private-key@database.example.invalid/office",
  OAUTH_REDIRECT_BASE:"https://office.example.invalid", OIDC_ENABLED:"true",
  OIDC_ISSUER:"https://id.example.invalid/realms/staff", OIDC_CLIENT_ID:"fixture",
  OIDC_CLIENT_SECRET:"fixture-private-key",OIDC_REQUIRED_ASSIGNMENT:"staff",
};
describe("standalone release configuration preflight",()=>{
  it.each([
    [{},0],
    [{OFFICE_DEPLOYMENT_PROFILE:"demo"},1],
    [{DATABASE_URL:""},1],
    [{OIDC_REQUIRED_ASSIGNMENT:""},1],
    [{LIVEKIT_URL:"wss://127.0.0.1:1"},1],
    [{LIVEKIT_API_KEY:" "},1],
    [{LIVEKIT_API_SECRET:"fixture-media-secret"},1],
    [{LIVEKIT_URL:"wss://127.0.0.1:1",LIVEKIT_API_KEY:"fixture-media-key",LIVEKIT_API_SECRET:"fixture-media-secret"},1],
  ] as const)("checks actual candidate entry without external calls (%j)",(override,exit)=>{
    const root=mkdtempSync(join(tmpdir(),"pixeloffice-release-config-"));
    const cwd=join(root,"cwd");mkdirSync(cwd);
    try {
      const child=spawnSync(process.execPath,["--require",loader,entry],{
        cwd,encoding:"utf8",timeout:18_000,env:{...fixture,...override,SystemRoot:process.env.SystemRoot},
      });
      expect(child.error).toBeUndefined();
      expect(child.signal).toBeNull();
      expect(child.status).toBe(exit);
      expect(child.stdout+child.stderr).not.toContain("fixture-private-key");
      expect(child.stdout+child.stderr).not.toContain(fixture.JWT_SECRET);
      expect(child.stdout).not.toContain("listening on all interfaces");
      if(exit===0) {
        expect(child.stdout).toContain("no external connectivity or schema was verified");
        expect(child.stdout).toContain("PIXEL_OFFICE_ADMISSION_GATE_V1");
      } else expect(child.stdout).not.toContain("PIXEL_OFFICE_ADMISSION_GATE_V1");
      if ("LIVEKIT_URL" in override || "LIVEKIT_API_KEY" in override || "LIVEKIT_API_SECRET" in override) {
        expect(child.stderr).toContain("Enterprise mode does not support configured managed media");
        for (const value of Object.values(override)) {
          if (value.trim()) expect(child.stdout + child.stderr).not.toContain(value);
        }
      }
    } finally { rmSync(root,{recursive:true,force:true}); }
  },20_000);
});

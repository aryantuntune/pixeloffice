// Validate only private local deployment configuration. This command is run
// with networking disabled before replacing a single-writer office. Database
// schema/backups and actual provider availability remain operator checks.
import "../load-env";
import { container } from "../container";
import { createDeploymentReadiness } from "../deployment/readiness";

const readiness = createDeploymentReadiness(process.env, {
  authConfig: container.authConfig,
  companySignIn: container.companySignIn,
  greytHrAuth: container.greytHrAuth,
  greytHrLoginConfig: container.greytHrLoginConfig,
  // No persistent services are initialized in this command. The preflight
  // must not accidentally certify the unavailable real layout repository.
  layouts: { ready: false },
});
const errors = [...readiness.preflightErrors];
if (process.env.OFFICE_DEPLOYMENT_PROFILE !== "enterprise") {
  errors.push("The standalone release launcher requires OFFICE_DEPLOYMENT_PROFILE=enterprise.");
}
if (!readiness.status().admissionReady) errors.push("No configured enterprise entry path is available.");
try {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname ||
      !url.username || url.pathname.length <= 1) throw new Error();
} catch {
  errors.push("Supply the intended durable PostgreSQL configuration and verify compatibility before rollout.");
}
if (errors.length > 0) {
  for (const error of errors) console.error("[PixelOffice] " + error);
  process.exitCode = 1;
} else {
  // Fixed capability receipt for the standalone launcher. Do not substitute
  // an older image that cannot enforce the admission marker.
  console.log("PIXEL_OFFICE_ADMISSION_GATE_V1");
  console.log("Local enterprise release configuration passed; no external connectivity or schema was verified.");
}

// Validate only private local deployment configuration. This command is run
// with networking disabled before replacing a single-writer office. Database
// schema/backups and actual provider availability remain operator checks.
import "../load-env";
import { container } from "../container";
import { createDeploymentReadiness } from "../deployment/readiness";
import { enterpriseStaticClientError } from "../http/static-client";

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
const staticPreflightError = enterpriseStaticClientError();
if (staticPreflightError) errors.push(staticPreflightError);
if (process.env.OFFICE_DEPLOYMENT_PROFILE !== "enterprise") {
  errors.push("The standalone release launcher requires OFFICE_DEPLOYMENT_PROFILE=enterprise.");
}
if (!readiness.status().admissionReady) errors.push("No configured enterprise entry path is available.");
// createDeploymentReadiness now validates the same strict pg configuration
// used by application startup, including CA and effective TLS policy; still
// no database connection is opened here.
if (errors.length > 0) {
  for (const error of errors) console.error("[PixelOffice] " + error);
  process.exitCode = 1;
} else {
  // Fixed capability receipt for the standalone launcher. Do not substitute
  // an older image that cannot enforce the admission marker.
  console.log("PIXEL_OFFICE_ADMISSION_GATE_V1");
  console.log("Local enterprise release configuration passed; no external connectivity or schema was verified.");
}
